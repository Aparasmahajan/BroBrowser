package app.bro.browser.ui

import android.text.format.DateUtils
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import app.bro.browser.MainActivity
import app.bro.browser.browser.Browser
import app.bro.browser.browser.LibraryView
import app.bro.browser.browser.Screen
import app.bro.browser.data.Bookmark
import app.bro.browser.downloads.Download
import app.bro.browser.downloads.DownloadRequest
import app.bro.browser.downloads.DownloadStatus
import app.bro.browser.offline.OfflineItem
import app.bro.browser.offline.OfflineStatus
import app.bro.browser.web.prettyUrl
import java.io.File

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun LibraryScreen(b: Browser, act: MainActivity) {
    var q by remember { mutableStateOf("") }
    var playing by remember { mutableStateOf<Pair<OfflineItem, String>?>(null) }
    val view = b.libraryView
    val leave = { b.screen = Screen.Browse }
    BackHandler { if (q.isNotEmpty()) q = "" else leave() }
    Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime))) {
        Bar(view.title, leave) {
            var clear by remember { mutableStateOf(false) }
            when (view) {
                LibraryView.History -> TextButton({ clear = true }) { Text("Clear") }
                LibraryView.Downloads -> TextButton({ b.downloads.clearFinished() }) { Text("Clear finished") }
                else -> Unit
            }
            if (clear) ClearHistory(b) { clear = false }
        }
        PrimaryScrollableTabRow(view.ordinal, edgePadding = 8.dp) {
            for (v in LibraryView.entries) Tab(v == view, { b.libraryView = v; q = "" }, text = { Text(v.title) }, unselectedContentColor = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        OutlinedTextField(q, { q = it }, Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp), placeholder = { Text("Search ${view.title.lowercase()}") }, leadingIcon = { Icon(Icons.Filled.Search, null) }, trailingIcon = if (q.isNotEmpty()) { { IconButton({ q = "" }) { Icon(Icons.Filled.Close, "Clear") } } } else null, singleLine = true, shape = MaterialTheme.shapes.extraLarge)
        val words = q.lowercase().split(' ').filter { it.isNotEmpty() }
        val hit = { t: List<String> -> words.all { w -> t.any { it.lowercase().contains(w) } } }
        Box(Modifier.weight(1f)) {
            when (view) {
                LibraryView.Bookmarks -> Bookmarks(b, act, hit)
                LibraryView.History -> History(b, hit)
                LibraryView.Sessions -> Sessions(b, hit)
                LibraryView.Downloads -> Downloads(b, act, hit)
                LibraryView.Offline -> Offline(b, hit) { i, f -> playing = i to f }
                LibraryView.Devices -> Devices(b, hit)
            }
        }
    }
    playing?.let { (i, f) -> OfflinePlayer(b, act, i, f) { playing = null } }
}

@Composable
private fun <T> Items(list: List<T>, icon: androidx.compose.ui.graphics.vector.ImageVector, empty: String, key: (T) -> Any, row: @Composable (T) -> Unit) =
    if (list.isEmpty()) EmptyState(icon, empty) else LazyColumn(Modifier.fillMaxSize()) { items(list, key) { row(it) } }

@Composable
private fun Bookmarks(b: Browser, act: MainActivity, hit: (List<String>) -> Boolean) {
    val list by b.library.bookmarks.flow.collectAsState()
    var menu by remember { mutableStateOf<Bookmark?>(null) }
    var rename by remember { mutableStateOf<Bookmark?>(null) }
    Items(list.filter { hit(listOf(it.title, it.url)) }, Icons.Outlined.StarBorder, if (list.isEmpty()) "Bookmark pages with the star in the menu." else "No results.", { it.url }) { m ->
        Row2(m.title, prettyUrl(m.url), icon = { SiteIcon(b, m.url) }, onLong = { menu = m }, end = { IconButton({ menu = m }) { Icon(Icons.Filled.MoreVert, "Options") } }) { b.screen = Screen.Browse; b.open(m.url) }
    }
    menu?.let { m ->
        Sheet({ menu = null }) {
            val run = { f: () -> Unit -> { menu = null; f() } }
            IconRow(Icons.Filled.Add, "Open in new tab", onClick = run { b.newTab(m.url) })
            IconRow(Icons.Outlined.VisibilityOff, "Open in private tab", onClick = run { b.newTab(m.url, private = true) })
            IconRow(Icons.Outlined.Edit, "Rename", onClick = run { rename = m })
            IconRow(Icons.Outlined.Share, "Share", onClick = run { shareText(act, m.url, m.title) })
            IconRow(Icons.Outlined.Delete, "Remove", danger = true, onClick = run { b.library.removeBookmark(m.url); b.sync.soon() })
        }
    }
    rename?.let { m -> AskText("Rename bookmark", m.title, onDismiss = { rename = null }) { b.library.renameBookmark(m.url, it); b.sync.soon() } }
}

private fun day(ts: Long): String = when {
    DateUtils.isToday(ts) -> "Today"
    DateUtils.isToday(ts + DateUtils.DAY_IN_MILLIS) -> "Yesterday"
    else -> java.text.DateFormat.getDateInstance(java.text.DateFormat.FULL).format(java.util.Date(ts))
}

@Composable
private fun History(b: Browser, hit: (List<String>) -> Boolean) {
    val list by b.library.history.flow.collectAsState()
    val found = list.filter { hit(listOf(it.title, it.url)) }
    if (found.isEmpty()) return EmptyState(Icons.Outlined.History, if (list.isEmpty()) "Pages you visit will appear here." else "No results.")
    val days = remember(found) { found.groupBy { day(it.ts) } }
    LazyColumn(Modifier.fillMaxSize()) {
        for ((d, entries) in days) {
            item(d) { SectionTitle(d) }
            items(entries, { "${it.ts}${it.url}" }) { h ->
                Row2(h.title, "${java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT).format(java.util.Date(h.ts))} · ${prettyUrl(h.url)}", icon = { SiteIcon(b, h.url) }, end = { IconButton({ b.library.removeHistory(h); b.sync.soon() }) { Icon(Icons.Filled.Close, "Remove", Modifier.size(18.dp)) } }) { b.screen = Screen.Browse; b.open(h.url) }
            }
        }
    }
}

@Composable
fun ClearHistory(b: Browser, close: () -> Unit) {
    val synced = if (b.sync.paired != null) " It’s cleared on ${b.sync.paired!!.name} too." else ""
    AlertDialog(close, title = { Text("Clear browsing history") }, text = {
        Column {
            Text("For the ${b.stores.profile(b.profileId).name} profile.$synced")
            val now = System.currentTimeMillis()
            for ((label, since) in listOf("Last hour" to now - 3_600_000, "Last 24 hours" to now - 86_400_000, "Everything" to 0L)) TextButton({ b.library.clearHistory(since); b.sync.soon(); b.say("History cleared"); close() }) { Text(label) }
        }
    }, confirmButton = {}, dismissButton = { TextButton(close) { Text("Cancel") } })
}

@Composable
private fun Sessions(b: Browser, hit: (List<String>) -> Boolean) {
    val list by b.stores.sessions.flow.collectAsState()
    var naming by remember { mutableStateOf(false) }
    var delete by remember { mutableStateOf<String?>(null) }
    Column {
        FilledTonalButton({ naming = true }, Modifier.padding(horizontal = 16.dp), enabled = b.openTabs().isNotEmpty()) { Text("Save the ${plural(b.openTabs().size, "tab")} open now") }
        Items(list.filter { s -> hit(listOf(s.name) + s.tabs.flatMap { listOf(it.title, it.url) }) }, Icons.Outlined.Tab, if (list.isEmpty()) "Save the tabs you have open and reopen them all later, here or on your computer." else "No results.", { it.id }) { s ->
            Row2(s.name, "${plural(s.tabs.size, "tab")} · ${ago(s.ts)}\n" + s.tabs.take(3).joinToString(", ") { it.title.ifBlank { prettyUrl(it.url) } }, icon = { Icon(Icons.Outlined.Tab, null) }, end = { IconButton({ delete = s.id }) { Icon(Icons.Outlined.Delete, "Delete session") } }) { b.restore(s.tabs) }
        }
    }
    if (naming) AskText("Save open tabs", "", "Name", onDismiss = { naming = false }) { b.stores.saveSession(it, b.openTabs()) }
    delete?.let { id -> Confirm("Delete this session?", if (b.sync.paired != null) "It’s deleted on your computer too." else "This can’t be undone.", "Delete", { delete = null }) { b.stores.sessions.update { l -> l.filter { it.id != id } } } }
}

@Composable
private fun Downloads(b: Browser, act: MainActivity, hit: (List<String>) -> Boolean) {
    val list by b.downloads.list.collectAsState()
    val speeds by b.downloads.speeds.collectAsState()
    var menu by remember { mutableStateOf<Download?>(null) }
    var add by remember { mutableStateOf(false) }
    val open = { d: Download -> runCatching { act.startActivity(b.downloads.openIntent(d)) }.onFailure { b.say("No app on this phone opens ${d.name.substringAfterLast('.', "that")} files.") } }
    Column {
        Row(Modifier.padding(horizontal = 12.dp)) {
            TextButton({ add = true }) { Text("New download") }
            if (list.any { it.status == DownloadStatus.Downloading || it.status == DownloadStatus.Queued }) TextButton({ b.downloads.pauseAll() }) { Text("Pause all") }
            if (list.any { it.status == DownloadStatus.Paused }) TextButton({ b.downloads.resumeAll() }) { Text("Resume all") }
        }
        Items(list.filter { hit(listOf(it.name, it.url)) }, Icons.Outlined.FileDownload, if (list.isEmpty()) "Files you download appear here, and in your phone’s Downloads folder." else "No results.", { it.id }) { d ->
            Column {
                val size = if (d.total > 0) "${bytes(d.received)} of ${bytes(d.total)}" else bytes(d.received)
                val speed = speeds[d.id] ?: 0
                val left = if (speed > 0 && d.total > 0) (d.total - d.received) / speed else -1
                val text = when (d.status) {
                    DownloadStatus.Completed -> "${bytes(d.received)} · ${prettyUrl(d.url).substringBefore('/').take(40)} · ${ago(d.finished ?: d.started)}"
                    DownloadStatus.Downloading -> size + (if (speed > 0) " · ${bytes(speed)}/s" else "") + (if (left >= 0) " · ${if (left < 60) "$left s" else "${left / 60} min"} left" else "")
                    DownloadStatus.Queued -> "Waiting its turn"
                    DownloadStatus.Paused -> "Paused · $size"
                    DownloadStatus.Waiting -> "${d.error} · $size"
                    DownloadStatus.Failed -> d.error ?: "Failed"
                }
                Row2(d.name, text, danger = d.status == DownloadStatus.Failed, icon = { Icon(fileIcon(d.mime), null) }, onLong = { menu = d }, end = {
                    Row {
                        when (d.status) {
                            DownloadStatus.Downloading, DownloadStatus.Queued -> IconButton({ b.downloads.pause(d.id) }) { Icon(Icons.Filled.Pause, "Pause") }
                            DownloadStatus.Paused, DownloadStatus.Waiting -> IconButton({ b.downloads.resume(d.id) }) { Icon(Icons.Filled.PlayArrow, "Resume") }
                            DownloadStatus.Failed -> IconButton({ b.downloads.retry(d.id) }) { Icon(Icons.Filled.Refresh, "Try again") }
                            else -> Unit
                        }
                        IconButton({ menu = d }) { Icon(Icons.Filled.MoreVert, "Options") }
                    }
                }) { if (d.status == DownloadStatus.Completed) open(d) else menu = d }
                if (d.status == DownloadStatus.Downloading) { if (d.total > 0) LinearProgressIndicator({ d.received.toFloat() / d.total }, Modifier.fillMaxWidth().padding(horizontal = 16.dp), drawStopIndicator = {}) else LinearProgressIndicator(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) }
            }
        }
    }
    menu?.let { d ->
        Sheet({ menu = null }) {
            val run = { f: () -> Unit -> { menu = null; f() } }
            if (d.status == DownloadStatus.Completed) {
                IconRow(Icons.Outlined.FileOpen, "Open", onClick = run { open(d) })
                IconRow(Icons.Outlined.Share, "Share", onClick = run { runCatching { act.startActivity(b.downloads.shareIntent(d)) } })
            }
            IconRow(Icons.Outlined.ContentCopy, "Copy link", onClick = run { copyText(act, d.url) })
            IconRow(Icons.Filled.Close, if (d.status == DownloadStatus.Completed) "Remove from list" else "Cancel and remove", onClick = run { b.downloads.remove(d.id) })
            if (d.status == DownloadStatus.Completed) IconRow(Icons.Outlined.Delete, "Delete file", danger = true, onClick = run { b.downloads.remove(d.id, deleteFile = true) })
        }
    }
    if (add) AskText("New download", "", "Link", "Download", { add = false }) { u -> val url = u.trim(); if (app.bro.browser.data.isWeb(url)) { act.askNotifications(); b.downloads.start(DownloadRequest(url, profileId = b.profileId)) } else b.say("That isn’t a web address.") }
}


private fun fileIcon(mime: String) = when (mime.substringBefore('/')) {
    "image" -> Icons.Outlined.Image; "video" -> Icons.Outlined.Movie; "audio" -> Icons.Outlined.MusicNote
    else -> if (mime.contains("android.package")) Icons.Outlined.Android else if (mime.contains("zip") || mime.contains("compressed")) Icons.Outlined.FolderZip else Icons.Outlined.Description
}

@Composable
private fun Offline(b: Browser, hit: (List<String>) -> Boolean, play: (OfflineItem, String) -> Unit) {
    val list by b.offline.list.collectAsState()
    var delete by remember { mutableStateOf<OfflineItem?>(null) }
    var pick by remember { mutableStateOf<OfflineItem?>(null) }
    val page = { i: OfflineItem -> b.openSavedPage(File(b.offline.folder(i), "page.mht"), i.title) }
    Items(list.filter { hit(listOf(it.title, it.pageUrl)) }, Icons.Outlined.DownloadForOffline, if (list.isEmpty()) "Pages and videos you save for offline appear here. Use Save in the menu." else "No results.", { it.id }) { i ->
        Column {
            val text = when (i.status) {
                OfflineStatus.Completed -> listOfNotNull(if (i.videos.isNotEmpty()) plural(i.videos.size, "video") else null, if (i.hasPage) "page" else null, prettyUrl(i.pageUrl).substringBefore('/')).joinToString(" · ") + (i.error?.let { "\n$it" } ?: "")
                OfflineStatus.Queued -> "Waiting its turn"
                OfflineStatus.Failed -> (i.error ?: "Failed") + if (i.hasPage) " The page itself is saved." else ""
                else -> i.stage
            }
            Row2(i.title, text, icon = { Icon(if (i.videos.isNotEmpty()) Icons.Outlined.Movie else Icons.Outlined.Article, null) }, end = {
                Row {
                    when (i.status) {
                        OfflineStatus.Working, OfflineStatus.Queued -> IconButton({ b.offline.pause(i.id) }) { Icon(Icons.Filled.Pause, "Pause") }
                        OfflineStatus.Paused, OfflineStatus.Failed -> IconButton({ b.offline.resume(i.id) }) { Icon(if (i.status == OfflineStatus.Failed) Icons.Filled.Refresh else Icons.Filled.PlayArrow, "Resume") }
                        else -> Unit
                    }
                    IconButton({ delete = i }) { Icon(Icons.Outlined.Delete, "Delete") }
                }
            }) { if (i.videos.size + (if (i.hasPage) 1 else 0) > 1) pick = i else if (i.videos.isNotEmpty()) play(i, i.videos[0]) else if (i.hasPage) page(i) }
            if (i.status == OfflineStatus.Working) { if (i.progress > 0) LinearProgressIndicator({ i.progress / 100 }, Modifier.fillMaxWidth().padding(horizontal = 16.dp), drawStopIndicator = {}) else LinearProgressIndicator(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) }
        }
    }
    pick?.let { i ->
        Sheet({ pick = null }) {
            Text(i.title, Modifier.padding(16.dp), style = MaterialTheme.typography.titleMedium)
            for (v in i.videos) IconRow(Icons.Outlined.PlayCircle, v.substringBeforeLast('.').replace('_', ' ')) { pick = null; play(i, v) }
            if (i.hasPage) IconRow(Icons.Outlined.Article, "The page") { pick = null; page(i) }
        }
    }
    delete?.let { i -> Confirm("Delete “${i.title}”?", "The saved page and videos are deleted from this phone.", "Delete", { delete = null }) { b.offline.delete(i.id) } }
}

@Composable
private fun Devices(b: Browser, hit: (List<String>) -> Boolean) {
    val list by b.sync.remoteTabs.collectAsState()
    val cfg by b.sync.config.flow.collectAsState()
    if (cfg.paired == null) return Column { EmptyState(Icons.Outlined.Devices, "Pair Bro on your computer to see the tabs open there, and keep bookmarks and history the same on both."); Row(Modifier.fillMaxWidth(), Arrangement.Center) { Button({ b.screen = Screen.Settings }) { Text("Set up sync") } } }
    if (list.isEmpty()) return EmptyState(Icons.Outlined.Devices, "No tabs open on your other devices.")
    LazyColumn(Modifier.fillMaxSize()) {
        for (d in list) {
            item(d.id) { SectionTitle("${d.name} · ${ago(d.ts)}") }
            items(d.tabs.filter { hit(listOf(it.title, it.url)) }) { t -> Row2(t.title.ifBlank { prettyUrl(t.url) }, prettyUrl(t.url), icon = { SiteIcon(b, t.url) }) { b.newTab(t.url) } }
        }
    }
}
