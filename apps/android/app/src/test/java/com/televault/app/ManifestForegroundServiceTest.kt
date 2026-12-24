package com.televault.app

import java.io.File
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Regressão S8 (Sentinel, E2E Fase 3): com targetSdk 35 o `SyncWorker` chama
 * `setForeground(ForegroundInfo)` e o SO derruba o app com
 * `InvalidForegroundServiceTypeException` se o service foreground do
 * WorkManager não declarar `foregroundServiceType="dataSync"` no manifest.
 *
 * O atributo vive em XML (não há como exercitar o start do FGS em teste JVM),
 * então a regra é fixada lendo o manifest — mesmo critério do AGENTS.md para
 * comportamento que só a plataforma provoca.
 */
class ManifestForegroundServiceTest {

    private val manifest: String by lazy {
        val candidates = listOf(
            File("src/main/AndroidManifest.xml"),
            File("app/src/main/AndroidManifest.xml"),
        )
        candidates.firstOrNull { it.exists() }?.readText()
            ?: error("AndroidManifest.xml não encontrado a partir de ${File(".").absolutePath}")
    }

    private val systemForegroundService: String by lazy {
        val match = Regex(
            """<service[^>]*android:name="androidx\.work\.impl\.foreground\.SystemForegroundService"[^>]*/>""",
            RegexOption.DOT_MATCHES_ALL,
        ).find(manifest)
        match?.value ?: error("service do WorkManager (SystemForegroundService) ausente no manifest")
    }

    @Test
    fun `service foreground do WorkManager declara tipo dataSync`() {
        assertTrue(
            "S8: SystemForegroundService precisa de android:foregroundServiceType=\"dataSync\"",
            systemForegroundService.contains("android:foregroundServiceType=\"dataSync\""),
        )
    }

    @Test
    fun `service funde com a declaracao da biblioteca para sobrescrever o tipo`() {
        assertTrue(
            "S8: sem tools:node=\"merge\" o manifest da biblioteca (sem tipo) prevalece",
            systemForegroundService.contains("tools:node=\"merge\""),
        )
    }

    @Test
    fun `permissao FOREGROUND_SERVICE_DATA_SYNC permanece declarada`() {
        assertTrue(
            "permissão de foreground dataSync obrigatória para o FGS",
            manifest.contains("android.permission.FOREGROUND_SERVICE_DATA_SYNC"),
        )
    }
}
