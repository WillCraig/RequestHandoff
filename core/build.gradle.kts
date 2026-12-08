import java.io.File
import org.gradle.api.DefaultTask
import org.gradle.api.file.RegularFileProperty
import org.gradle.api.provider.Property
import org.gradle.api.provider.Provider
import org.gradle.api.tasks.Input
import org.gradle.api.tasks.OutputFile
import org.gradle.api.tasks.TaskAction

plugins {
    kotlin("jvm")
}

// 2024.3 (sinceBuild 243) runs on Java 21. verifyPluginProjectConfiguration
// rejects a plugin bytecode target older than the platform requirement.
kotlin {
    jvmToolchain(21)
}

base {
    archivesName = "requesthandoff-core"
}

dependencies {
    compileOnly(kotlin("stdlib"))
    testImplementation(kotlin("stdlib"))
    testImplementation("org.jetbrains.kotlin:kotlin-test-junit5")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
    testImplementation("com.networknt:json-schema-validator:3.0.9")
}

tasks.test {
    useJUnitPlatform()
}

// Versioning (hard rule, see AGENTS.md): core's VERSION is generated at
// build time from git by the same first-parent formula the root plugin
// uses (RequestHandoffVersionSource in buildSrc). The checked-in
// gradle.properties holds MAJOR.MINOR plus the baseline; PATCH is never
// hand-edited. The generated Version.kt is a source root, so a fresh
// clone compiles immediately, and because the task's input is the
// computed version it re-runs when the version moves (never stale).
val generatedKotlinDir = layout.buildDirectory.dir("generated/kotlin")

val computedCoreVersion: Provider<String> = providers.of(RequestHandoffVersionSource::class) {
    parameters {
        projectDir.set(rootProject.projectDir)
        baselineCommit.set(rootProject.providers.gradleProperty("requesthandoff.version.baseline.commit"))
        startingPatch.set(rootProject.providers.gradleProperty("requesthandoff.version.baseline.startingPatch"))
        version.set(rootProject.providers.gradleProperty("version"))
    }
}

abstract class GenerateVersionTask : DefaultTask() {
    @get:Input
    abstract val version: Property<String>

    @get:OutputFile
    abstract val outputFile: RegularFileProperty

    @TaskAction
    fun generate() {
        val out = outputFile.get().asFile
        out.parentFile.mkdirs()
        out.writeText("package com.willcraig.requesthandoff.core\n\nconst val VERSION = \"${version.get()}\"\n")
    }
}

val generateVersion = tasks.register<GenerateVersionTask>("generateVersion") {
    group = "build"
    description = "Generates core VERSION from git."
    version.set(computedCoreVersion)
    outputFile.set(generatedKotlinDir.map { it.file("com/willcraig/requesthandoff/core/Version.kt") })
}

kotlin.sourceSets.getByName("main").kotlin.srcDir(generatedKotlinDir)

// The core jar filename follows the same computed version (not the
// checked-in placeholder).
tasks.named<org.gradle.jvm.tasks.Jar>("jar") {
    archiveVersion.convention(computedCoreVersion)
}

tasks.named("compileKotlin") {
    dependsOn(generateVersion)
}

tasks.named("compileTestKotlin") {
    dependsOn(generateVersion)
}
