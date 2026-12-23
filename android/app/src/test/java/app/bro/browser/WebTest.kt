package app.bro.browser

import app.bro.browser.data.DEFAULT_SEARCH
import app.bro.browser.web.AdBlock
import app.bro.browser.web.FilterEngine
import app.bro.browser.web.ReqType
import app.bro.browser.web.hostOf
import app.bro.browser.web.resolveInput
import app.bro.browser.web.siteOf
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File

class WebTest {
    private fun engine(vararg l: String) = FilterEngine.Builder().addAll(listOf(l.asSequence())).build()
    private fun FilterEngine.blocks(url: String, doc: String = "news.example", type: Int = ReqType.SCRIPT) = shouldBlock(url, doc, type)

    @Test fun `host filters cover subdomains only`() {
        val e = engine("||ads.com^")
        assertTrue(e.blocks("https://ads.com/x.js")); assertTrue(e.blocks("https://a.b.ads.com/x.js"))
        assertFalse(e.blocks("https://badads.com/x.js")); assertFalse(e.blocks("https://ads.com.evil.org/"))
    }
    @Test fun `patterns, wildcards, separators and anchors`() {
        val e = engine("/banner/*/img^", "|https://start.com/a", "end.gif|", "||cdn.com/ads/", "&ad_box=")
        assertTrue(e.blocks("https://x.com/banner/foo/img?1")); assertTrue(e.blocks("https://x.com/banner/foo/img")); assertFalse(e.blocks("https://x.com/banner/foo/imgraph"))
        assertTrue(e.blocks("https://start.com/abc")); assertFalse(e.blocks("https://y.com/?u=https://start.com/abc"))
        assertTrue(e.blocks("https://x.com/end.gif")); assertFalse(e.blocks("https://x.com/end.gif?1"))
        assertTrue(e.blocks("https://a.cdn.com/ads/1.js")); assertFalse(e.blocks("https://a.cdn.com/uploads/1.js"))
        assertTrue(e.blocks("https://x.com/?a=1&ad_box=2"))
    }
    @Test fun `options`() {
        val e = engine("||t.com^\$third-party", "/pix.\$image", "||s.com^\$script,domain=a.com|~sub.a.com", "/ad[0-9]+\\.js/", "||p.com^\$removeparam=x", "||pop.com^\$popup")
        assertTrue(e.blocks("https://t.com/1")); assertFalse(e.blocks("https://t.com/1", "www.t.com"))
        assertTrue(e.blocks("https://x.com/pix.gif", type = ReqType.IMAGE)); assertFalse(e.blocks("https://x.com/pix.js"))
        assertTrue(e.blocks("https://s.com/1", "a.com")); assertFalse(e.blocks("https://s.com/1", "sub.a.com")); assertFalse(e.blocks("https://s.com/1", "b.com"))
        assertTrue(e.blocks("https://x.com/ad12.js")); assertFalse(e.blocks("https://p.com/")); assertFalse(e.blocks("https://pop.com/"))
    }
    @Test fun `exceptions, important, badfilter`() {
        val e = engine("||ads.com^", "@@||ads.com/ok.js", "||hard.com^\$important", "@@||hard.com^", "||gone.com^", "||gone.com^\$badfilter", "@@||shop.example^\$document", "@@||plain.example^\$generichide", "##.ad")
        assertFalse(e.blocks("https://ads.com/ok.js")); assertTrue(e.blocks("https://ads.com/no.js")); assertTrue(e.blocks("https://hard.com/")); assertFalse(e.blocks("https://gone.com/"))
        assertTrue(e.pageAllowed("https://shop.example/x")); assertFalse(e.pageAllowed("https://other.example/"))
        assertTrue(e.cosmeticsFor("plain.example", listOf(".ad")).isEmpty()); assertEquals(listOf(".ad"), e.cosmeticsFor("other.example", listOf(".ad")))
    }
    @Test fun `hiding rules`() {
        val e = engine("##.ad-box", "##div[data-ad]", "site.com##.promo", "~not.com##.wide", "site.com#@#.ad-box", "x.com##+js(foo)", "x.com#?#.a:has-text(b)", "google.*##.gads", "!#if env_firefox", "##.ff", "!#endif")
        assertEquals(listOf(".ad-box"), e.cosmeticsFor("a.com", listOf(".ad-box", ".other"))); assertTrue(e.cosmeticsFor("www.site.com", listOf(".ad-box")).isEmpty())
        assertTrue(e.cosmetics("www.site.com").containsAll(listOf(".promo", "div[data-ad]"))); assertFalse(e.cosmetics("a.com").contains(".promo"))
        assertTrue(e.cosmeticsFor("not.com", listOf(".wide")).isEmpty()); assertTrue(e.cosmetics("www.google.co.uk").contains(".gads")); assertTrue(e.cosmeticsFor("a.com", listOf(".ff")).isEmpty())
    }

    /** With the real lists beside it (-Dbro.lists=dir), check correctness and speed. */
    @Test fun `real lists`() {
        val dir = File(System.getProperty("bro.lists") ?: ""); assumeTrue(dir.isDirectory)
        val t0 = System.nanoTime()
        val e = FilterEngine.Builder().addAll(dir.listFiles()!!.map { it.readLines().asSequence() }).build()
        val load = (System.nanoTime() - t0) / 1_000_000
        assertTrue(e.blocks("https://securepubads.g.doubleclick.net/tag/js/gpt.js", "cnn.com")); assertTrue(e.blocks("https://www.google-analytics.com/analytics.js", "cnn.com"))
        assertTrue(e.blocks("https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js", "example.org"))
        for ((u, d) in listOf("https://en.wikipedia.org/w/load.php?modules=site" to "en.wikipedia.org", "https://github.githubassets.com/assets/app.js" to "github.com", "https://code.jquery.com/jquery-3.7.1.min.js" to "example.org", "https://fonts.googleapis.com/css2?family=Roboto" to "example.org", "https://m.youtube.com/s/player/base.js" to "m.youtube.com")) assertFalse(u, e.blocks(u, d))
        val urls = (0 until 5000).map { "https://cdn$it.example.com/assets/v$it/chunk-$it.min.js?hash=$it&lang=en" }
        val t1 = System.nanoTime(); urls.forEach { e.blocks(it) }
        println("lists: ${e.size} filters in $load ms; ${(System.nanoTime() - t1) / 5000 / 1000} µs per request")
    }

    @Test fun `address bar`() {
        fun r(s: String) = resolveInput(s, DEFAULT_SEARCH)
        assertEquals("https://example.com", r("example.com")); assertEquals("http://localhost:3000/x", r("localhost:3000/x")); assertEquals("http://192.168.1.5:8080", r("192.168.1.5:8080"))
        assertEquals("https://www.youtube.com/results?search_query=lofi%20beats", r("yt lofi beats")); assertEquals("https://www.google.com/search?q=what%20is%20a%2Bb%3F", r("what is a+b?"))
        assertEquals("https://en.wikipedia.org/w/index.php?search=Electron", r("!w Electron")); assertEquals("", r("  "))
    }
    @Test fun `hosts and sites`() {
        assertEquals("a.b.com", hostOf("https://user:pw@A.b.com:8080/x@y")); assertEquals("b.co.uk", siteOf("a.b.co.uk")); assertEquals("b.com", siteOf("x.a.b.com")); assertEquals("1.2.3.4", siteOf("1.2.3.4"))
        assertEquals(ReqType.FRAME, AdBlock.guessType("/x", "text/html,application/xhtml+xml"))
    }
}
