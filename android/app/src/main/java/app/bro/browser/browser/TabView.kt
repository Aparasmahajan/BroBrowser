package app.bro.browser.browser

import android.annotation.SuppressLint
import android.content.Context
import android.content.MutableContextWrapper
import android.view.MotionEvent
import android.webkit.WebView
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout

/** WebView that knows when the page itself is pulled past its top (pages with inner scrollers aren't). */
class BroWebView(context: Context) : WebView(context) {
    var onPulledPastTop: (Boolean) -> Unit = {}

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (event.actionMasked == MotionEvent.ACTION_DOWN) onPulledPastTop(false)
        return super.onTouchEvent(event)
    }

    override fun onOverScrolled(scrollX: Int, scrollY: Int, clampedX: Boolean, clampedY: Boolean) {
        super.onOverScrolled(scrollX, scrollY, clampedX, clampedY)
        if (clampedY && scrollY == 0) onPulledPastTop(true)
    }
}

/** A tab's page with pull-to-refresh around it. The context follows the activity across restarts. */
@SuppressLint("ViewConstructor")
class TabView(private val wrapper: MutableContextWrapper) : SwipeRefreshLayout(wrapper) {
    val web = BroWebView(wrapper)

    init {
        addView(web, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
        isEnabled = false
        web.onPulledPastTop = { if (!isRefreshing) isEnabled = it }
        setOnRefreshListener { web.reload() }
    }

    fun rebase(context: Context) { wrapper.baseContext = context }
}
