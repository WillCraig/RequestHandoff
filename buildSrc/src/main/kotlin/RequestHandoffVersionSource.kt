import java.util.concurrent.TimeUnit
import org.gradle.api.file.DirectoryProperty
import org.gradle.api.provider.Property
import org.gradle.api.provider.ValueSource
import org.gradle.api.provider.ValueSourceParameters
import org.gradle.api.tasks.Input

/**
 * Computes the plugin version from git (versioning hard rule, see AGENTS.md).
 * PATCH = startingPatch + count(commit) - count(baseline) using first-parent
 * counts; on a side branch the landing version (merge-base count + 1) is
 * used. Falls back to the checked-in [parameters.version] when git history
 * is unavailable. A ValueSource keeps this configuration-cache safe: the
 * git query runs when the version is queried, never from a cached value
 * computed at a previous commit.
 */
abstract class RequestHandoffVersionParameters : ValueSourceParameters {
    @get:Input
    abstract val projectDir: DirectoryProperty

    @get:Input
    abstract val baselineCommit: Property<String>

    @get:Input
    abstract val startingPatch: Property<String>

    @get:Input
    abstract val version: Property<String>
}

abstract class RequestHandoffVersionSource : ValueSource<String, RequestHandoffVersionParameters> {
    override fun obtain(): String {
        val params = parameters
        val projectDir = params.projectDir.get().asFile
        val fullVersion = params.version.get()

        fun git(vararg args: String): String {
            val proc = ProcessBuilder(listOf("git") + args)
                .directory(projectDir)
                .redirectErrorStream(true)
                .start()
            try {
                val text = proc.inputStream.bufferedReader().use { it.readText() }.trim()
                if (!proc.waitFor(30, TimeUnit.SECONDS)) {
                    proc.destroy()
                    throw IllegalStateException("git ${args.joinToString(" ")} timed out")
                }
                if (proc.exitValue() != 0) throw IllegalStateException("git ${args.joinToString(" ")} failed: $text")
                return text
            } finally {
                runCatching { proc.destroy() }
            }
        }

        return runCatching {
            val baseline = params.baselineCommit.get()
            val startingPatch = params.startingPatch.get().toInt()
            val majorMinor = fullVersion.substringBeforeLast(".")
            val mainRef = runCatching { git("rev-parse", "--verify", "origin/main") }
                .fold({ "origin/main" }, { runCatching { git("rev-parse", "--verify", "main") }.fold({ "main" }, { "main" }) })
            val countB = git("rev-list", "--first-parent", "--count", baseline).toInt()
            val headSha = git("rev-parse", "HEAD")
            val onMain = git("rev-list", "--first-parent", mainRef).lines().any { it.trim() == headSha }
            val countC = if (onMain) {
                git("rev-list", "--first-parent", "--count", "HEAD").toInt()
            } else {
                git("rev-list", "--first-parent", "--count", git("merge-base", "HEAD", mainRef)).toInt() + 1
            }
            "$majorMinor.${startingPatch + countC - countB}"
        }.getOrElse { fullVersion }
    }
}
