package dev.shipkey.app

import android.app.Application
import android.content.Context
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.fragment.app.FragmentActivity
import com.github.takahirom.roborazzi.captureScreenRoboImage
import dev.shipkey.app.ui.Root
import dev.shipkey.kit.AssertionCredential
import dev.shipkey.kit.AssertionOptions
import dev.shipkey.kit.DeploymentInfo
import dev.shipkey.kit.HttpAnswer
import dev.shipkey.kit.ShipkeyJson
import dev.shipkey.kit.SoftwareSigner
import dev.shipkey.kit.Transport
import java.time.Instant
import java.util.TimeZone
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The app from its first screen to a decision, against an issuer made of canned answers. Each step leaves a picture in
 * app/build/screens; nothing compares them, they are there to be looked at.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [36], qualifiers = "w411dp-h891dp-xhdpi", application = Application::class)
class ScreensTest {
    @get:Rule val screen = createAndroidComposeRule<ComponentActivity>()
    private val app: Application get() = RuntimeEnvironment.getApplication()
    private val issuer = CannedIssuer()

    private val signer = object : Signer {
        var refuse: SignException? = null
        val origins = mutableListOf<String>()
        override var activity: FragmentActivity? = null
        override suspend fun sign(options: AssertionOptions, origin: String, deployment: DeploymentInfo?): AssertionCredential {
            origins += origin
            refuse?.let { throw it }
            return AssertionCredential(byteArrayOf(1), byteArrayOf(2), byteArrayOf(3), byteArrayOf(4))
        }
    }

    @Before fun prepare() {
        TimeZone.setDefault(TimeZone.getTimeZone("UTC"))
        if (!androidx.work.WorkManager.isInitialized()) androidx.work.WorkManager.initialize(app, androidx.work.Configuration.Builder().build())
    }

    private fun start(paired: Boolean = true): AppModel {
        if (paired) app.getSharedPreferences("shipkey", Context.MODE_PRIVATE).edit()
            .putString("gateways", ShipkeyJson.encodeToString(listOf(Gateway("Example keys", HOST, "https://$HOST", "https://$HOST")))).commit()
        val key = SoftwareSigner()
        val model = AppModel(app, issuer, signer) { key }
        model.start()
        screen.setContent { Root(model) }
        model.cameToFront()
        settle()
        return model
    }

    /** The clients answer on another thread: waited for, not slept for. */
    private fun settle() = repeat(8) { Thread.sleep(25); screen.waitForIdle() }

    private fun picture(name: String) = captureScreenRoboImage("build/screens/$name.png")
    private fun words(id: Int, vararg args: Any) = screen.activity.getString(id, *args)

    @Test fun welcome() {
        start(paired = false)
        screen.onNodeWithText(words(R.string.welcome_title)).assertIsDisplayed()
        picture("welcome")
    }

    @Test fun pairs() {
        val model = start(paired = false)
        model.open("https://$HOST/pair")
        settle()
        picture("pair")
        screen.onNodeWithText(words(R.string.pair)).performClick()
        settle()
        assertEquals(listOf(HOST), model.gateways.map { it.host })
        assertTrue(model.screens.isEmpty())
    }

    @Test fun `approves in the chat`() {
        val model = start()
        assertEquals(3, model.waiting)
        picture("chat")
        screen.onAllNodesWithText(words(R.string.approve)).onFirst().performScrollTo().performClick()
        settle()
        assertEquals(listOf("approve"), issuer.decided)
        assertTrue(model.records.single().approved)
        picture("chat-approved")
    }

    @Test fun `shows a request whole, and rejects it`() {
        val model = start()
        model.open("https://$HOST/#${CannedIssuer.PAID}")
        settle()
        picture("request")
        screen.onNodeWithText(words(R.string.reject)).performClick()
        settle()
        assertEquals(listOf("reject"), issuer.decided)
        picture("request-rejected")
    }

    @Test fun `a request that cannot be signed here opens the issuer's page, and stays undecided`() {
        val model = start()
        signer.refuse = SignException.NotHere()
        model.open("https://$HOST/#${CannedIssuer.PAID}")
        settle()
        screen.onNodeWithText(words(R.string.approve)).performClick()
        settle()
        assertTrue(issuer.decided.isEmpty())
        assertTrue(model.records.isEmpty())
        assertEquals("https://$HOST/#${CannedIssuer.PAID}", org.robolectric.Shadows.shadowOf(app).nextStartedActivity?.dataString)
    }

    @Test fun `a plan with parts the app does not show is approved on the page`() {
        issuer.product = ""","deploy":{"repo":"https://git.example.com/acme"}"""
        val model = start()
        screen.onNodeWithText(words(R.string.plan_on_page)).performScrollTo().assertIsDisplayed()
        picture("product-page")
        screen.onAllNodesWithText(words(R.string.approve)).onLast().performScrollTo().performClick()
        settle()
        assertTrue(issuer.decided.isEmpty())
        assertTrue(signer.origins.isEmpty())
        assertTrue(model.records.isEmpty())
        assertEquals("https://$HOST/provision/#WXYZ", org.robolectric.Shadows.shadowOf(app).nextStartedActivity?.dataString)
    }

    @Test fun `a plan that is a token alone is approved here`() {
        issuer.product = ""
        start()
        screen.onAllNodesWithText(words(R.string.plan_on_page)).assertCountEquals(0)
        screen.onAllNodesWithText(words(R.string.approve)).onLast().performScrollTo().performClick()
        settle()
        assertEquals(listOf("https://$HOST"), signer.origins)
        assertEquals(listOf("product approve"), issuer.decided)
    }

    @Test fun `signs for the issuer's own port`() {
        val model = start(paired = false)
        model.open("https://$HOST:8443/pair")
        settle()
        screen.onNodeWithText(words(R.string.pair)).performClick()
        settle()
        assertEquals(listOf("https://$HOST:8443"), signer.origins)
        assertEquals("https://$HOST:8443", model.link(model.gateways.single(), dev.shipkey.kit.ApprovalLink.Kind.Pair).origin)
    }

    @Test fun `registers for push only where the issuer names this app`() {
        issuer.push = true
        issuer.apps = "\"com.example.other:00\""
        val model = start()
        model.tookPushToken("a-token")
        settle()
        model.cameToFront()
        settle()
        assertTrue(issuer.inboxes.size > 1 && issuer.inboxes.none { "a-token" in it })
    }

    @Test fun `registers for push where the issuer names it`() {
        issuer.push = true
        issuer.apps = "\"${app.packageName}:00\""
        val model = start()
        model.tookPushToken("a-token")
        settle()
        model.cameToFront()
        settle()
        assertTrue(issuer.inboxes.any { "a-token" in it })
    }

    @Test fun `shows a deploy`() {
        start().open("https://$HOST/deploy#ca-0123456789abcdef01234567")
        settle()
        screen.onNodeWithText(words(R.string.token_may)).assertIsDisplayed()
        picture("deploy")
    }

    @Test fun keys() {
        val model = start()
        model.tab = Tab.KEYS
        settle()
        picture("keys")
        model.show(Screen.PhoneKey)
        settle()
        picture("phone-key")
    }

    @Test fun `lists the agents and the gateways`() {
        val model = start()
        model.show(Screen.Agents("https://$HOST"))
        settle()
        screen.onNodeWithText(words(R.string.show_agents)).performClick()
        settle()
        picture("agents")
        model.close()
        model.menuOpen = true
        settle()
        picture("gateways")
    }

    @Test @Config(qualifiers = "zh-rCN-w360dp-h740dp-xhdpi") fun `in Chinese, on a small phone`() {
        val model = start()
        picture("zh-chat")
        model.open("https://$HOST/#${CannedIssuer.PAID}")
        settle()
        picture("zh-request")
    }

    @Test @Config(qualifiers = "ja-w360dp-h740dp-xhdpi", fontScale = 1.3f) fun `in Japanese, with large letters`() {
        start()
        picture("ja-chat")
    }

    private companion object { const val HOST = "keys.example.com" }
}

/** An issuer's answers, with three requests that wait. */
class CannedIssuer : Transport {
    val decided = mutableListOf<String>()
    val inboxes = mutableListOf<String>()
    var push = false
    var apps = ""
    /** Null: no provisioner. Otherwise one product request waits, with this at the end of its JSON. */
    var product: String? = null
    private fun plan(status: String) = """{"id":"pr-1","status":"$status","product":"acme","worker":"acme-api","secretName":"GATEWAY_TOKEN","providers":["openai"],"days":90,"note":"The new product.","requestedBy":"claude-code-web","createdAt":"${ago(0)}"$product}"""
    private fun ago(minutes: Long) = Instant.now().minusSeconds(minutes * 60).toString()

    private val known = """"id":"cg-1","env":"claude-code-web","title":"Publish the docs site","why":"The docs build is ready; I need to upload it and point docs.example.com at it.",
        "requestedFrom":"203.0.113.7, Tokyo","createdAt":"${ago(12)}""""
    private val paid = """"id":"cg-2","env":"codex-media#7f3a","title":"Make the launch video","why":"Three 10 second clips for the launch post.",
        "spend":{"limitUsd":12,"estimateUsd":7.5,"services":["fal","elevenlabs"]},"requestedFrom":"198.51.100.4","createdAt":"${ago(3)}""""
    private val manifest = """"manifestCurrent":true,"manifest":{"tokenHours":12,"renewDays":7,"gateway":{"providers":["openai","anthropic","gemini"]},
        "cloudflare":[{"scope":"account","permissions":["Workers Scripts Write","D1 Write","DNS Read"]}],"jwt":{"audiences":["npm.example.com"]},"read":{"keys":{"workspace":["SENTRY_TOKEN"]}}}"""
    private val paidRest = """"manifestCurrent":true,"manifest":{"tokenHours":2,"renewDays":1,"gateway":{"providers":["fal","elevenlabs","ark"]}},
        "capability":{"name":"spend.paid","effect":"Calls paid media models","worst":"Spends the whole limit on nothing useful","tier":"red"}"""
    private val deploy = """"id":"ca-0123456789abcdef01234567","rule":"site-deploy","repository":"example/site","ref":"refs/heads/main","sha":"4be1f0c2a97d3e5b6f80112233445566778899aa",
        "workflow":"deploy.yml","runId":"123456","actor":"octocat","createdAt":"${ago(1)}""""

    override suspend fun send(url: String, body: ByteArray?, headers: Map<String, String>): HttpAnswer {
        val path = url.removePrefix("https://keys.example.com").removePrefix(":8443")
        val sent = body?.decodeToString().orEmpty()
        val action = path.substringAfterLast('/')
        return HttpAnswer(200, when {
            path == "/.well-known/shipkey.json" -> """{"version":1,"name":"Example keys","rpId":"keys.example.com","origin":"https://keys.example.com","issuer":"https://keys.example.com","api":"https://keys.example.com","kind":"workers","androidApps":[$apps]${if (product != null) ""","provisioner":"https://keys.example.com/provision"""" else ""}}"""
            path == "/provision/app/requests" -> """{"requests":[{"code":"WXYZ","approveUrl":"https://keys.example.com/provision/#WXYZ","request":${plan("pending")}}]}"""
            path == "/provision/actions/act" -> { decided += "product approve"; """{"request":${plan("approved")}}""" }
            path == "/app/inbox" -> { inboxes += sent; """{"device":{"id":"dv-1"},"pushFcm":$push,"grants":[{$known,"code":"$KNOWN"},{$paid,"code":"$PAID","profile":"cap:spend.paid"}],"deploys":[{$deploy}]}""" }
            path == "/approvals/find" -> if (PAID in sent) """{$paid,"status":"pending",$paidRest}""" else """{$known,"status":"pending",$manifest}"""
            path.endsWith("/options") -> """{"publicKey":{"challenge":"AAAA","rpId":"keys.example.com"}}"""
            path == "/devices/pair" -> """{"device":{"id":"dv-1","name":"Phone"}}"""
            path == "/admin/list" -> """{"grants":[{$known,"status":"issued"},{"id":"cg-9","env":"gemini-cli","status":"issued"}]}"""
            path == "/ci/approvals/ca-0123456789abcdef01234567" -> """{$deploy,"status":"pending","ruleCurrent":true,"previousSha":"9d8c7b6a5f4e3d2c1b0a","minutes":15,"cloudflare":[{"scope":"account","permissions":["Workers Scripts Write"]}]}"""
            action == "approve" || action == "reject" -> {
                decided += action
                val status = if (action == "approve") "approved" else "rejected"
                if (path.startsWith("/ci/")) """{$deploy,"status":"$status"}""" else if ("cg-2" in path) """{$paid,"status":"$status",$paidRest}""" else """{$known,"status":"$status",$manifest}"""
            }
            else -> return HttpAnswer(404, """{"error":"not_found"}""")
        })
    }

    companion object { const val KNOWN = "ABCD-EFGH"; const val PAID = "NPQR-STUV" }
}
