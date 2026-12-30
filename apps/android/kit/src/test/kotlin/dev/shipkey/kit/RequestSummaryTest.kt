package dev.shipkey.kit

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

/** The same cases as the iOS app's RequestSummaryTests: both phones have to show the same amount. */
class RequestSummaryTest {
    private fun paid(why: String?, note: String? = null) = RequestSummary.of(null, why, note, "spend.paid", true)

    @Test fun theHighestAmountInTheReasonIsTheOneShown() {
        for ((why, usd) in listOf(
            "two test runs; estimate $2, hard cap $5" to 5.0,
            "预计约 5 美元，上限 8 美元" to 8.0,
            "每次约 0.6–1.6 美元，合计不超过 5 美元" to 5.0,
            "预计 0.01 美元，上限 0.05 美元" to 0.05,
            "约 250 个回答，预计 7 美元，超过 12 美元就停" to 12.0,
            "within 3 USD, 8 clips" to 3.0,
            "between $2-5 for 90 images" to 5.0,
            "a batch for $1,500.50" to 1500.5,
            "training, US$1.5k" to 1500.0,
            "预算 2 万美元" to 20000.0,
            "cap 5$" to 5.0,
            "$3 may be enough" to 3.0,
        )) assertEquals(why, usd, paid(why).spending?.usd)
    }

    @Test fun aPaidRequestWithoutAnAmountSaysSo() {
        for (why in listOf("render 6 shots on RunPod", "", null)) {
            assertNotNull(paid(why).spending)
            assertNull(paid(why).spending?.usd)
        }
    }

    @Test fun servicesAreTheOnesNamedInTheirOrder() {
        assertEquals(listOf("runpod", "deepseek", "fal"), paid("Setbox 渲染（RunPod GPU、DeepSeek）对比 Wan（fal），$8").spending?.services)
        assertEquals(emptyList<String>(), paid("a false start in the market").spending?.services)
    }

    @Test fun anAmountCountsOnlyWhereItCanBeSpent() {
        assertNull(RequestSummary.of(null, "set the store price to $5", null, "store.write", false).spending)
        assertEquals(0.04, RequestSummary.of(null, "redraw one image, about $0.04", null, null, true).spending?.usd)
        assertNull(RequestSummary.of(null, "run the tests", null, null, true).spending)
    }

    @Test fun whatTheAgentDeclaredWinsOverItsReason() {
        val summary = RequestSummary.of("Render test", "RunPod against fal, $100 saved", null, "spend.paid", true, DeclaredSpend(8.0, 5.0, listOf("fal")))
        assertEquals("Render test", summary.purpose)
        assertEquals(RequestSummary.Spending(8.0, 5.0, listOf("fal"), RequestSummary.Source.DECLARED), summary.spending)
        // An estimate above the limit is not hidden.
        assertEquals(9.0, RequestSummary.of(null, null, null, "spend.paid", true, DeclaredSpend(5.0, 9.0)).spending?.usd)
    }

    @Test fun aSessionLabelIsNoReason() {
        assertEquals("1a2B3c4D", paid(null, "claude session 1a2B3c4D").session)
        assertNull(paid(null, "claude session 1a2B3c4D").purpose)
        assertNull(paid(null, "codex session ?").session)
        assertNull(paid(null, "mcp").purpose)
        assertEquals("Nightly build agent", paid(null, "Nightly build agent").purpose)
    }

    @Test fun anIssuerThatSendsNeitherFieldStillDecodes() {
        val old = """{"id":"g-1","env":"agent-1","code":"ABCD-1234","profile":"cap:spend.paid","why":"cap $5"}"""
        assertEquals(5.0, ShipkeyJson.decodeFromString<InboxGrant>(old).summary.spending?.usd)
        val new = """{"id":"g-1","env":"agent-1","status":"pending","title":"Render test","spend":{"limitUsd":8,"estimateUsd":null,"services":["runpod"]}}"""
        assertEquals(listOf("runpod"), ShipkeyJson.decodeFromString<GrantRequest>(new).summary.spending?.services)
    }
}
