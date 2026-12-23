package app.bro.browser.downloads

import android.content.ContentValues
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Environment
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import android.webkit.URLUtil
import app.bro.browser.browser.Browser
import app.bro.browser.data.JsonStore
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import java.io.File
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLDecoder
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

data class DownloadRequest(
    val url: String, val mime: String? = null, val disposition: String? = null, val name: String? = null, val size: Long = -1,
    val referer: String? = null, val cookies: String? = null, val userAgent: String? = null, val private: Boolean = false, val profileId: String = "default",
)

enum class DownloadStatus { Queued, Downloading, Paused, Waiting, Completed, Failed }

/** One piece of a file: bytes from..to (to = -1: until the end), `pos` = next byte wanted. */
@Serializable data class Piece(val from: Long, val to: Long, val pos: Long)

@Serializable
data class Download(
    val id: String, val url: String, val name: String, val mime: String, val uri: String,
    val total: Long = -1, val received: Long = 0, val status: DownloadStatus = DownloadStatus.Queued, val error: String? = null,
    val pieces: List<Piece> = emptyList(), val etag: String? = null, val resumable: Boolean = false,
    val referer: String? = null, val userAgent: String? = null, val cookies: String? = null,
    val started: Long = System.currentTimeMillis(), val finished: Long? = null,
    val private: Boolean = false, val profileId: String = "default",
    /** Picked with "Ask where to save": the file is the user's from the start. */
    val ownFile: Boolean = false,
)

private class HttpError(val code: Int) : IOException("The server answered $code")
private class Changed : IOException("The file changed on the server")

/**
 * Downloads straight into the phone's Downloads folder, over several connections when the server
 * allows it. Each piece's progress is saved, so a download survives pauses, lost networks and
 * restarts. Private tabs' downloads are never written to the list on disk.
 */
class DownloadManager(private val b: Browser) {
    private val store = JsonStore(File(b.stores.dir, "downloads.json"), ListSerializer(Download.serializer()), emptyList())
    private val state = MutableStateFlow(store.value)
    val list: StateFlow<List<Download>> get() = state
    /** Bytes per second, by download. */
    val speeds = MutableStateFlow<Map<String, Long>>(emptyMap())
    private val jobs = HashMap<String, Job>()
    private val resolver get() = b.app.contentResolver
    private val limiter = RateLimiter()
    private val net = b.app.getSystemService(ConnectivityManager::class.java)

    val active: List<Download> get() = state.value.filter { it.status == DownloadStatus.Downloading || it.status == DownloadStatus.Queued }

    fun init() {
        // Interrupted by the last exit: carry on.
        change { l -> l.map { if (it.status == DownloadStatus.Downloading) it.copy(status = DownloadStatus.Queued) else it } }
        net.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) { Browser.main.post(::networkChanged) }
        })
        schedule()
    }

    private fun networkChanged() {
        if (!allowed()) {
            for (d in state.value) if (d.status == DownloadStatus.Downloading) stop(d.id, DownloadStatus.Waiting, "Waiting for Wi-Fi")
        } else if (state.value.any { it.status == DownloadStatus.Waiting }) {
            change { l -> l.map { if (it.status == DownloadStatus.Waiting) it.copy(status = DownloadStatus.Queued, error = null) else it } }
            schedule()
        }
    }

    private fun allowed(): Boolean {
        val caps = net.getNetworkCapabilities(net.activeNetwork) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) && (!b.prefs.wifiOnly || caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED))
    }

    private fun change(fn: (List<Download>) -> List<Download>) {
        state.value = fn(state.value)
        store.set(state.value.filter { !it.private })
    }

    private fun edit(id: String, fn: (Download) -> Download) = change { l -> l.map { if (it.id == id) fn(it) else it } }
    fun get(id: String) = state.value.find { it.id == id }

    // --- Adding ------------------------------------------------------------------------

    /** `to`: a file the user picked; else a new one in Downloads. */
    fun start(r: DownloadRequest, to: Uri? = null) {
        b.scope.launch {
            val made = withContext(Dispatchers.IO) {
                runCatching {
                    if (r.url.startsWith("data:")) { val (mime, bytes) = dataUrl(r.url); return@runCatching saveBytes(r.copy(mime = mime), bytes, to) to null }
                    val name = nameFor(r)
                    val mime = mimeFor(name, r.mime)
                    val uri = to ?: createFile(name, mime)
                    val shown = displayName(uri) ?: name
                    shown to Download(UUID.randomUUID().toString(), r.url, shown, mime, uri.toString(), r.size, referer = r.referer, userAgent = r.userAgent, cookies = r.cookies, private = r.private, profileId = r.profileId, ownFile = to != null)
                }
            }
            made.onFailure { b.say("Couldn’t start the download: ${it.message}") }
            val (name, d) = made.getOrNull() ?: return@launch
            if (d == null) return@launch b.say("Saved $name")
            change { listOf(d) + it }
            b.say("Downloading $name")
            schedule()
        }
    }

    /** Ready-made bytes (blob: and data: addresses). Returns the file's name. */
    fun saveBytes(r: DownloadRequest, bytes: ByteArray, to: Uri? = null): String {
        val name = nameFor(r)
        val mime = mimeFor(name, r.mime)
        val uri = to ?: createFile(name, mime)
        resolver.openOutputStream(uri, "w")!!.use { it.write(bytes) }
        if (to == null) publish(uri)
        val shown = displayName(uri) ?: name
        val d = Download(UUID.randomUUID().toString(), r.url.take(200), shown, mime, uri.toString(), bytes.size.toLong(), bytes.size.toLong(), DownloadStatus.Completed, finished = System.currentTimeMillis(), private = r.private, profileId = r.profileId, ownFile = to != null)
        Browser.main.post { change { listOf(d) + it } }
        return shown
    }

    private fun dataUrl(url: String): Pair<String, ByteArray> {
        val head = url.substringAfter("data:").substringBefore(',')
        val body = url.substringAfter(',')
        val bytes = if (head.endsWith(";base64")) android.util.Base64.decode(URLDecoder.decode(body.replace("+", "%2B"), "UTF-8"), android.util.Base64.DEFAULT) else URLDecoder.decode(body.replace("+", "%2B"), "UTF-8").toByteArray()
        return head.substringBefore(';').ifBlank { "text/plain" } to bytes
    }

    fun nameFor(r: DownloadRequest): String {
        val star = Regex("filename\\*=(?:UTF-8|utf-8)''([^;]+)").find(r.disposition.orEmpty())?.groupValues?.get(1)?.let { runCatching { URLDecoder.decode(it.replace("+", "%2B"), "UTF-8") }.getOrNull() }
        val raw = r.name ?: star ?: URLUtil.guessFileName(if (r.url.startsWith("http")) r.url else null, r.disposition, r.mime)
        return raw.replace(Regex("[\\\\/:*?\"<>|\\x00-\\x1f]"), "_").trim('.', ' ').take(120).ifBlank { "download" }
    }

    fun mimeFor(name: String, given: String?): String =
        given?.substringBefore(';')?.trim()?.takeIf { it.contains('/') && it != "application/octet-stream" && it != "application/force-download" }
            ?: MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase()) ?: "application/octet-stream"

    private fun createFile(name: String, mime: String): Uri = resolver.insert(
        MediaStore.Downloads.EXTERNAL_CONTENT_URI,
        ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, name)
            put(MediaStore.Downloads.MIME_TYPE, mime)
            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
            put(MediaStore.Downloads.IS_PENDING, 1)
            // Unfinished files are cleared by Android after a week by default: allow a month.
            put(MediaStore.MediaColumns.DATE_EXPIRES, System.currentTimeMillis() / 1000 + 30 * 86_400)
        },
    ) ?: throw IOException("no room in Downloads")

    private fun publish(uri: Uri) = resolver.update(uri, ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0); putNull(MediaStore.MediaColumns.DATE_EXPIRES) }, null, null)

    private fun displayName(uri: Uri): String? = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { if (it.moveToFirst()) it.getString(0) else null }

    // --- Commands ------------------------------------------------------------------------

    fun pause(id: String) = stop(id, DownloadStatus.Paused, null)

    fun resume(id: String) {
        edit(id) { it.copy(status = DownloadStatus.Queued, error = null) }
        schedule()
    }

    /** From the beginning again. */
    fun retry(id: String) {
        edit(id) { if (it.resumable) it.copy(status = DownloadStatus.Queued, error = null) else it.copy(status = DownloadStatus.Queued, error = null, pieces = emptyList(), received = 0) }
        schedule()
    }

    fun pauseAll() = active.forEach { pause(it.id) }
    fun resumeAll() = state.value.filter { it.status == DownloadStatus.Paused || it.status == DownloadStatus.Waiting }.forEach { resume(it.id) }

    /** Off the list; an unfinished file goes too, a finished one only with `deleteFile`. */
    fun remove(id: String, deleteFile: Boolean = false) {
        val d = get(id) ?: return
        val job = jobs.remove(id)
        job?.cancel()
        change { l -> l.filter { it.id != id } }
        if (d.status != DownloadStatus.Completed || deleteFile) b.scope.launch(Dispatchers.IO) {
            job?.join()
            runCatching { if (d.ownFile) android.provider.DocumentsContract.deleteDocument(resolver, Uri.parse(d.uri)) else resolver.delete(Uri.parse(d.uri), null, null) }
        }
        schedule()
    }

    fun clearFinished() = change { l -> l.filter { it.status != DownloadStatus.Completed && it.status != DownloadStatus.Failed } }

    private fun stop(id: String, to: DownloadStatus, why: String?) {
        jobs.remove(id)?.cancel()
        edit(id) { if (it.status == DownloadStatus.Completed) it else it.copy(status = to, error = why) }
        schedule()
    }

    fun openIntent(d: Download): Intent = Intent(Intent.ACTION_VIEW).setDataAndType(Uri.parse(d.uri), d.mime).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
    fun shareIntent(d: Download): Intent = Intent.createChooser(Intent(Intent.ACTION_SEND).setType(d.mime).putExtra(Intent.EXTRA_STREAM, Uri.parse(d.uri)).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), d.name)

    // --- The queue -------------------------------------------------------------------------

    fun schedule() {
        val limit = b.prefs.maxDownloads.coerceIn(1, 10)
        for (d in state.value.filter { it.status == DownloadStatus.Queued }.sortedBy { it.started }) {
            if (jobs.size >= limit) break
            if (d.id in jobs) continue
            if (!allowed()) { edit(d.id) { it.copy(status = DownloadStatus.Waiting, error = if (b.prefs.wifiOnly) "Waiting for Wi-Fi" else "Waiting for a connection") }; continue }
            edit(d.id) { it.copy(status = DownloadStatus.Downloading, error = null) }
            jobs[d.id] = b.scope.launch { run(d.id) }
        }
        if (active.isNotEmpty()) TransferService.ensure(b)
    }

    private suspend fun run(id: String) {
        var tries = 0
        var last = get(id)?.received ?: 0
        while (true) {
            try {
                transfer(get(id) ?: return)
                withContext(Dispatchers.IO) { get(id)?.let { if (!it.ownFile) publish(Uri.parse(it.uri)) } }
                edit(id) { it.copy(status = DownloadStatus.Completed, finished = System.currentTimeMillis(), total = it.received, cookies = null, pieces = emptyList()) }
                b.say("${get(id)?.name} downloaded")
                break
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val d = get(id) ?: return
                if (d.received > last) { tries = 0; last = d.received }
                if (e is Changed) edit(id) { it.copy(pieces = emptyList(), received = 0, etag = null) }
                val fatal = e is HttpError && e.code in 400..499 && e.code != 408 && e.code != 429 || e is FileNotFoundException || e is SecurityException
                if (!fatal && !allowed()) {
                    edit(id) { it.copy(status = DownloadStatus.Waiting, error = "Waiting for a connection") }
                    break
                }
                if (fatal || ++tries > 6) {
                    edit(id) { it.copy(status = DownloadStatus.Failed, error = e.message ?: "The download stopped") }
                    break
                }
                delay(minOf(30_000L, 1000L shl tries))
            }
        }
        jobs.remove(id)
        speeds.value -= id
        schedule()
    }

    private fun connect(d: Download, range: String?): HttpURLConnection {
        val c = URL(d.url).openConnection() as HttpURLConnection
        c.connectTimeout = 20_000
        c.readTimeout = 30_000
        c.setRequestProperty("Accept-Encoding", "identity")
        d.userAgent?.let { c.setRequestProperty("User-Agent", it) }
        d.referer?.let { c.setRequestProperty("Referer", it) }
        d.cookies?.let { c.setRequestProperty("Cookie", it) }
        range?.let { c.setRequestProperty("Range", it); if (d.pieces.isNotEmpty()) d.etag?.let { e -> c.setRequestProperty("If-Range", e) } }
        return c
    }

    private suspend fun transfer(start: Download) = withContext(Dispatchers.IO) {
        val id = start.id
        var d = start
        if (d.pieces.isEmpty()) {
            // One byte tells whether the server can send parts, and how big the file is.
            val c = connect(d, "bytes=0-0")
            try {
                val code = c.responseCode
                if (code !in listOf(200, 206, 416)) throw HttpError(code)
                val total = if (code == 206) c.getHeaderField("Content-Range")?.substringAfter('/')?.toLongOrNull() ?: -1 else c.contentLengthLong
                val parts = code == 206 && total > 0
                val etag = c.getHeaderField("ETag")?.takeIf { !it.startsWith("W/") } ?: c.getHeaderField("Last-Modified")
                val n = if (!parts || total < 4L * 1024 * 1024) 1 else minOf(b.prefs.downloadConnections.coerceIn(1, 16).toLong(), total / (2L * 1024 * 1024)).toInt()
                val pieces = if (parts) (0 until n).map { i -> val f = total * i / n; Piece(f, total * (i + 1) / n - 1, f) } else listOf(Piece(0, -1, 0))
                d = d.copy(total = total, pieces = pieces, etag = etag, resumable = parts, received = 0)
            } finally { c.disconnect() }
        } else if (!d.resumable) d = d.copy(pieces = listOf(Piece(0, -1, 0)), received = 0)
        val plan = d
        withContext(Dispatchers.Main.immediate) { edit(id) { plan.copy(status = it.status) } }

        resolver.openFileDescriptor(Uri.parse(d.uri), "rw").use { pfd ->
            if (pfd == null) throw FileNotFoundException("The file is gone")
            val channel = FileOutputStream(pfd.fileDescriptor).channel
            if (plan.received == 0L) runCatching { channel.truncate(0) }
            val pos = plan.pieces.map { AtomicLong(it.pos) }
            fun snapshot() = plan.pieces.mapIndexed { i, p -> p.copy(pos = pos[i].get()) }
            try {
                coroutineScope {
                    val meter = launch {
                        var before = snapshot().sumOf { it.pos - it.from }
                        while (true) {
                            delay(700)
                            val now = snapshot()
                            val got = now.sumOf { it.pos - it.from }
                            val speed = (got - before) * 1000 / 700
                            before = got
                            withContext(Dispatchers.Main) {
                                speeds.value += (id to speed)
                                edit(id) { it.copy(pieces = now, received = got) }
                            }
                        }
                    }
                    coroutineScope { plan.pieces.forEachIndexed { i, p -> launch { piece(plan, p, pos[i], channel) } } }
                    meter.cancel()
                }
            } finally {
                val now = snapshot()
                Browser.main.post { edit(id) { if (it.pieces.isEmpty() && it.status == DownloadStatus.Completed) it else it.copy(pieces = now, received = now.sumOf { p -> p.pos - p.from }) } }
            }
            val got = snapshot().sumOf { it.pos - it.from }
            if (plan.total > 0 && got != plan.total) throw IOException("The connection closed early")
            channel.force(true)
            withContext(Dispatchers.Main) { edit(id) { it.copy(received = got) } }
        }
    }

    @OptIn(kotlinx.coroutines.InternalCoroutinesApi::class)
    private suspend fun piece(d: Download, p: Piece, pos: AtomicLong, out: FileChannel) {
        if (p.to >= 0 && pos.get() > p.to) return
        val c = connect(d, if (d.resumable) "bytes=${pos.get()}-${p.to}" else null)
        // Blocking reads don't notice cancellation: closing the connection makes them.
        val ctx = currentCoroutineContext()
        val watcher = ctx[Job]!!.invokeOnCompletion(onCancelling = true, invokeImmediately = true) { if (it != null) runCatching { c.disconnect() } }
        try {
            val code = c.responseCode
            if (d.resumable && code == 200) throw Changed()
            if (code != if (d.resumable) 206 else 200) throw HttpError(code)
            val buf = ByteArray(64 * 1024)
            c.inputStream.use { input ->
                while (true) {
                    ctx.ensureActive()
                    val room = if (p.to >= 0) minOf(buf.size.toLong(), p.to + 1 - pos.get()).toInt() else buf.size
                    if (room <= 0) break
                    val n = input.read(buf, 0, room)
                    if (n < 0) break
                    val bb = ByteBuffer.wrap(buf, 0, n)
                    var at = pos.get()
                    while (bb.hasRemaining()) at += out.write(bb, at)
                    pos.set(at)
                    limiter.take(n, b.prefs.downloadSpeedLimit).let { if (it > 0) delay(it) }
                }
            }
            if (p.to >= 0 && pos.get() <= p.to) throw IOException("The connection closed early")
        } catch (e: IOException) {
            ctx.ensureActive() // closed because we were cancelled
            throw e
        } finally {
            watcher.dispose()
            c.disconnect()
        }
    }

    fun flush() = store.flush()
}
