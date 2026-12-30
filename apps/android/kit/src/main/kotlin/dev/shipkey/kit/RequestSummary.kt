package dev.shipkey.kit

/** The three things an approver needs at a glance: which session asks, what for, and what it costs where. */
data class RequestSummary(
    val session: String?,           // the agent session behind an environment many sessions share
    val purpose: String?,           // the task in the agent's words, or null when it gave no reason
    val spending: Spending?,        // null when the request is not about money
) {
    enum class Source { DECLARED, REASON }

    data class Spending(
        val usd: Double?,           // the most it may cost, by the agent's own word; null when it named none
        val expectedUsd: Double?,   // what it expects, when that is less than the most
        val services: List<String>, // the services it named, as gateway provider names
        val source: Source,
    )

    companion object {
        private val label = Regex("^[a-z0-9-]+ session \\S+$", RegexOption.IGNORE_CASE)
        private val sessionLabel = Regex("^[a-z0-9-]+ session ([A-Za-z0-9_-]{4,40})$", RegexOption.IGNORE_CASE)

        /**
         * [capability] is the capability's name; [gateway] whether the request gives model or media routes, where an
         * amount in the reason is money it will spend rather than, say, the price of a product.
         */
        fun of(title: String?, why: String?, note: String?, capability: String?, gateway: Boolean, spend: DeclaredSpend? = null): RequestSummary {
            fun words(text: String?) = text?.trim()?.ifEmpty { null }
            // A note is often only the session's label, which is no reason: "claude session 1a2b3c4d", "mcp".
            val reason = words(why)?.takeUnless(::isLabel) ?: words(note)?.takeUnless(::isLabel)
            val read = reason?.let(::highestUsd)
            val declared = spend?.services?.ifEmpty { null }
            val spending = when {
                spend != null && (spend.limitUsd != null || spend.estimateUsd != null) -> {
                    val most = listOfNotNull(spend.limitUsd, spend.estimateUsd).max()
                    Spending(most, spend.estimateUsd?.takeIf { it < most }, declared ?: servicesIn(reason.orEmpty()), Source.DECLARED)
                }
                capability?.startsWith("spend.") == true || (gateway && read != null) ->
                    Spending(read, null, declared ?: servicesIn(reason.orEmpty()), Source.REASON)
                else -> null
            }
            return RequestSummary(note?.let { sessionLabel.find(it)?.groupValues?.get(1) }, words(title) ?: reason, spending)
        }

        private fun isLabel(note: String) = note == "mcp" || label.containsMatchIn(note)

        private const val NUMBER = "([0-9][0-9,]*(?:\\.[0-9]+)?)"
        private const val SCALE = "\\s*(k(?![a-z])|m(?![a-z])|thousand|million|千|万|萬)?"
        private val amounts = listOf(
            "(?:US)?\\$\\s*$NUMBER$SCALE",                                              // $5, US$1.5k
            "\\$\\s*[0-9][0-9.,]*\\s*(?:-|–|—|~|～|to|到|至)\\s*$NUMBER$SCALE",          // the end of $2-5
            "$NUMBER$SCALE\\s*(?:美元|美金|USD|US dollars?|dollars?|ドル)",               // 5 美元, 3 USD
            "$NUMBER()\\$(?![0-9])",                                                    // 5$
        ).map { Regex(it, RegexOption.IGNORE_CASE) }
        private val scales = mapOf("k" to 1e3, "thousand" to 1e3, "千" to 1e3, "m" to 1e6, "million" to 1e6, "万" to 1e4, "萬" to 1e4)

        /**
         * The highest dollar amount a text names. A reason usually gives an estimate and a cap ("about $5, at most $8"),
         * so the highest is the one to approve against; when it is wrong it is wrong on the careful side.
         */
        fun highestUsd(text: String): Double? = amounts.flatMap { it.findAll(text) }.mapNotNull { match ->
            match.groupValues[1].replace(",", "").toDoubleOrNull()?.times(scales[match.groupValues[2].lowercase()] ?: 1.0)
        }.maxOrNull()

        private val services = listOf(
            "openai" to "openai|gpt|chatgpt", "gemini" to "gemini|veo", "xai" to "xai|grok", "deepseek" to "deepseek",
            "openrouter" to "openrouter", "anthropic" to "anthropic", "fal" to "fal", "ark" to "ark|seedance",
            "elevenlabs" to "elevenlabs", "fish" to "fish", "runpod" to "runpod", "browseruse" to "browser ?use",
        ).map { (id, words) -> id to Regex("(?<![a-z0-9])(?:$words)(?![a-z0-9])", RegexOption.IGNORE_CASE) }

        /** The paid services a text names, as gateway provider names, in the order it names them. */
        fun servicesIn(text: String): List<String> =
            services.mapNotNull { (id, words) -> words.find(text)?.let { id to it.range.first } }.sortedBy { it.second }.map { it.first }
    }
}
