package com.televault.ui.model

/**
 * Modelos de UI do protótipo TeleVault Android.
 * Dados de demonstração em [DemoData] mantêm as telas navegáveis sem rede.
 */

enum class DriveKind { Folder, Image, Video, Pdf, Audio, Archive, Other }

data class DriveItem(
    val id: String,
    val name: String,
    val kind: DriveKind,
    val sizeBytes: Long = 0L,
    val modifiedAt: Long = System.currentTimeMillis(),
    val childCount: Int = 0,
    val mimeType: String = "",
)

enum class TransferDirection { Upload, Download }

enum class TransferStatus { Queued, Active, Paused, Completed, Failed, Cancelled }

/** Fase fina do item (P0-1): criptografando e separada de enviando/ativo. */
enum class TransferPhaseUi { Queued, Encrypting, Sending, Paused, Completed, Failed, Cancelled }

data class TransferItem(
    val id: String,
    val name: String,
    val direction: TransferDirection,
    val status: TransferStatus,
    val progress: Float,
    val totalBytes: Long,
    val speedBytesPerSecond: Long = 0L,
    val etaSeconds: Long = 0L,
    val partsDone: Int = 0,
    val partsTotal: Int = 6,
    val startedAt: Long = System.currentTimeMillis(),
    val error: String? = null,
    val phase: TransferPhaseUi = TransferPhaseUi.Queued,
)

enum class SyncStatus { Idle, Pending, Syncing, Downloading, Paused, Done, Error }

data class SyncChat(
    val id: Long,
    val title: String,
    val isChannel: Boolean,
    val status: SyncStatus,
    val progress: Float,
    val mediaCount: Int,
    val mediaDone: Int,
    val lastSyncAt: Long = System.currentTimeMillis(),
    val error: String? = null,
)

data class FolderChannel(
    val id: Long,
    val title: String,
    val path: String,
    val synced: Boolean,
    val missing: Int,
    val totalBytes: Long,
    val lastSyncAt: Long = System.currentTimeMillis(),
)

data class MissingMedia(
    val id: Long,
    val name: String,
    val chatTitle: String,
    val sizeBytes: Long,
    val status: SyncStatus,
    // N1: msgId só é único dentro do chat — a identidade da linha é
    // (chatType, chatId, msgId). `key` é estável para o LazyColumn e para o
    // mapa de origem do download.
    val chatType: String = "channel",
    val chatId: String? = null,
) {
    val key: String get() = "$chatType:${chatId.orEmpty()}:$id"
}

enum class AuditLevel { Ok, Info, Warn, Error, Critical }

enum class AuditCategory { Index, Files, Crypto, Network, Error }

data class AuditEvent(
    val id: String,
    val timestamp: Long,
    val level: AuditLevel,
    val category: AuditCategory,
    val message: String,
    val path: String? = null,
    val durationMs: Long? = null,
    val hmac: String = "",
    val merkleRoot: String = "",
    val blockIndex: Long = 0,
    val fileId: String = "",
    val partIndex: Int = 0,
    val offset: Long = 0,
    val length: Long = 0,
)

enum class LogLevel { Ok, Info, Warn, Error }

data class LogEntry(
    val id: Long,
    val timestamp: Long,
    val level: LogLevel,
    val tag: String,
    val message: String,
    val thread: String = "main",
    val stackTrace: String? = null,
)

enum class PreviewKind { Image, Video, Pdf, Audio, Other }

data class PreviewItem(
    val msgId: Long,
    val name: String,
    val kind: PreviewKind,
    val mimeType: String,
    val sizeBytes: Long,
    val width: Int = 1920,
    val height: Int = 1080,
    val durationSeconds: Long = 0,
    val pages: Int = 0,
    val chatTitle: String = "TeleVault",
    val date: Long = System.currentTimeMillis(),
    val partIndex: Int = 0,
)

data class AppSettings(
    val cacheGb: Int = 10,
    val uploadConcurrency: Int = 3,
    val downloadConcurrency: Int = 4,
    val dedicatedMediaConnection: Boolean = true,
    val generateThumbnails: Boolean = true,
    val preloadPreviews: Boolean = false,
    val autoSync: Boolean = false,
    val syncIntervalMinutes: Int = 60,
    val syncWifiOnly: Boolean = true,
    val syncInBackground: Boolean = true,
    val autoCreateFolderChannels: Boolean = true,
    val showFolderChannels: Boolean = true,
    val autoLock: Boolean = true,
    val autoLockMinutes: Int = 5,
    val biometric: Boolean = true,
)

object DemoData {

    private const val MINUTE = 60_000L
    private const val HOUR = 60 * MINUTE
    private const val DAY = 24 * HOUR

    val rootItems = listOf(
        DriveItem("f1", "Documentos", DriveKind.Folder, childCount = 42, modifiedAt = System.currentTimeMillis() - 2 * HOUR),
        DriveItem("f2", "Fotos 2026", DriveKind.Folder, childCount = 318, modifiedAt = System.currentTimeMillis() - DAY),
        DriveItem("f3", "Vídeos", DriveKind.Folder, childCount = 12, modifiedAt = System.currentTimeMillis() - 3 * DAY),
        DriveItem("f4", "Backups", DriveKind.Folder, childCount = 5, modifiedAt = System.currentTimeMillis() - 7 * DAY),
        DriveItem("f5", "Música", DriveKind.Folder, childCount = 87, modifiedAt = System.currentTimeMillis() - 12 * DAY),
        DriveItem("i1", "contrato-final.pdf", DriveKind.Pdf, 2_411_724, System.currentTimeMillis() - 40 * MINUTE, mimeType = "application/pdf"),
        DriveItem("i2", "IMG_20261202_184501.jpg", DriveKind.Image, 4_812_332, System.currentTimeMillis() - 3 * HOUR, mimeType = "image/jpeg"),
        DriveItem("i3", "demo-4k.mp4", DriveKind.Video, 184_221_334, System.currentTimeMillis() - 5 * HOUR, mimeType = "video/mp4"),
        DriveItem("i4", "indice-v3.bin", DriveKind.Archive, 8_112_000, System.currentTimeMillis() - 9 * HOUR, mimeType = "application/octet-stream"),
        DriveItem("i5", "notas-reuniao.txt", DriveKind.Other, 12_884, System.currentTimeMillis() - DAY, mimeType = "text/plain"),
    )

    val documentsItems = listOf(
        DriveItem("d1", "Contratos", DriveKind.Folder, childCount = 8, modifiedAt = System.currentTimeMillis() - 3 * HOUR),
        DriveItem("d2", "Impostos 2026", DriveKind.Folder, childCount = 14, modifiedAt = System.currentTimeMillis() - 2 * DAY),
        DriveItem("d3", "contrato-final.pdf", DriveKind.Pdf, 2_411_724, System.currentTimeMillis() - 40 * MINUTE, mimeType = "application/pdf"),
        DriveItem("d4", "proposta-comercial.pdf", DriveKind.Pdf, 1_100_512, System.currentTimeMillis() - DAY, mimeType = "application/pdf"),
        DriveItem("d5", "planilha-custos.xlsx", DriveKind.Other, 88_120, System.currentTimeMillis() - 2 * DAY, mimeType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
        DriveItem("d6", "backup-indice.zip", DriveKind.Archive, 55_012_120, System.currentTimeMillis() - 4 * DAY, mimeType = "application/zip"),
    )

    val photosItems = listOf(
        DriveItem("p1", "IMG_20261202_184501.jpg", DriveKind.Image, 4_812_332, System.currentTimeMillis() - 3 * HOUR, mimeType = "image/jpeg"),
        DriveItem("p2", "IMG_20261202_190233.jpg", DriveKind.Image, 5_112_001, System.currentTimeMillis() - 2 * HOUR, mimeType = "image/jpeg"),
        DriveItem("p3", "PXL_20261130_102244.jpg", DriveKind.Image, 3_998_112, System.currentTimeMillis() - 2 * DAY, mimeType = "image/jpeg"),
        DriveItem("p4", "PXL_20261129_221018.jpg", DriveKind.Image, 6_220_774, System.currentTimeMillis() - 3 * DAY, mimeType = "image/jpeg"),
    )

    val videosItems = listOf(
        DriveItem("v1", "demo-4k.mp4", DriveKind.Video, 184_221_334, System.currentTimeMillis() - 5 * HOUR, mimeType = "video/mp4"),
        DriveItem("v2", "reuniao-2026-11-30.mp4", DriveKind.Video, 402_112_884, System.currentTimeMillis() - 2 * DAY, mimeType = "video/mp4"),
    )

    fun itemsFor(path: String): List<DriveItem> = when {
        path.startsWith("Documentos") -> documentsItems
        path.startsWith("Fotos") -> photosItems
        path.startsWith("Vídeos") -> videosItems
        path.isBlank() -> rootItems
        else -> emptyList()
    }

    val transfers = listOf(
        TransferItem("t1", "backup-indice.zip", TransferDirection.Upload, TransferStatus.Active, 0.42f, 55_012_120, 2_400_000, 18, 3, 8),
        TransferItem("t2", "IMG_20261203_101201.jpg", TransferDirection.Upload, TransferStatus.Active, 0.78f, 6_112_884, 1_900_000, 4, 7, 8),
        TransferItem("t3", "demo-4k.mp4", TransferDirection.Download, TransferStatus.Active, 0.31f, 184_221_334, 4_800_000, 96, 2, 32),
        TransferItem("t4", "contrato-final.pdf", TransferDirection.Download, TransferStatus.Paused, 0.65f, 2_411_724, 0, 0, 5, 8),
        TransferItem("t5", "foto-antiga.png", TransferDirection.Download, TransferStatus.Failed, 0.12f, 9_112_000, 0, 0, 1, 8, error = "FLOOD_WAIT_31"),
        TransferItem("t6", "proposta-comercial.pdf", TransferDirection.Upload, TransferStatus.Completed, 1f, 1_100_512, 0, 0, 8, 8),
        TransferItem("t7", "reuniao-2026-11-30.mp4", TransferDirection.Download, TransferStatus.Completed, 1f, 402_112_884, 0, 0, 32, 32),
        TransferItem("t8", "planilha-custos.xlsx", TransferDirection.Upload, TransferStatus.Failed, 0.55f, 88_120, 0, 0, 2, 4, error = "Timeout na parte 3"),
    )

    val syncChats = listOf(
        SyncChat(1, "TeleVault Drive", true, SyncStatus.Syncing, 0.62f, 284, 176),
        SyncChat(2, "Documentos", true, SyncStatus.Syncing, 0.35f, 42, 15),
        SyncChat(3, "Fotos 2026", true, SyncStatus.Done, 1f, 318, 318),
        SyncChat(4, "Vídeos", true, SyncStatus.Pending, 0f, 12, 0),
        SyncChat(5, "Backups", true, SyncStatus.Error, 0.5f, 5, 2, error = "Índice remoto divergente"),
    )

    val folderChannels = listOf(
        FolderChannel(11, "Documentos", "/Documentos", true, 0, 1_400_000_000),
        FolderChannel(12, "Fotos 2026", "/Fotos 2026", true, 0, 18_400_000_000),
        FolderChannel(13, "Vídeos", "/Vídeos", false, 4, 920_000_000),
        FolderChannel(14, "Backups", "/Backups", false, 1, 55_000_000),
    )

    val missingMedia = listOf(
        MissingMedia(101, "IMG_20261202_184501.jpg", "Fotos 2026", 4_812_332, SyncStatus.Pending),
        MissingMedia(102, "IMG_20261202_190233.jpg", "Fotos 2026", 5_112_001, SyncStatus.Downloading),
        MissingMedia(103, "demo-4k.mp4", "Vídeos", 184_221_334, SyncStatus.Pending),
        MissingMedia(104, "reuniao-2026-11-30.mp4", "Vídeos", 402_112_884, SyncStatus.Error),
    )

    val auditEvents = listOf(
        AuditEvent(
            "a1", System.currentTimeMillis() - 2 * MINUTE, AuditLevel.Ok, AuditCategory.Index,
            "Índice local mesclado com remoto (3-way)", "indice-v3.bin", 412,
            hmac = "9f2c41ab77d0e8c1", merkleRoot = "3b7a19f0c2de48a6", blockIndex = 8842,
            fileId = "f_2f8a1c", partIndex = 0, offset = 0, length = 8_112_000,
        ),
        AuditEvent(
            "a2", System.currentTimeMillis() - 6 * MINUTE, AuditLevel.Info, AuditCategory.Files,
            "Parte 3/8 enviada para o canal Documentos", "/Documentos/backup-indice.zip", 1_204,
            hmac = "51ce0a8bb243f7d9", merkleRoot = "8c1d92e4aa31b07f", blockIndex = 8841,
            fileId = "f_77b0aa", partIndex = 3, offset = 2_097_152, length = 2_097_152,
        ),
        AuditEvent(
            "a3", System.currentTimeMillis() - 11 * MINUTE, AuditLevel.Warn, AuditCategory.Network,
            "Rate limit atingido; backoff de 31s aplicado", null, 31_000,
            hmac = "aa01bb22cc33dd44", merkleRoot = "f00dfacecafe1234", blockIndex = 8840,
            fileId = "f_2f8a1c", partIndex = 5, offset = 10_485_760, length = 2_097_152,
        ),
        AuditEvent(
            "a4", System.currentTimeMillis() - 18 * MINUTE, AuditLevel.Ok, AuditCategory.Crypto,
            "Master key desembrulhada via scrypt (N=2^15)", null, 96,
            hmac = "beefcafe00112233", merkleRoot = "0123456789abcdef", blockIndex = 8839,
            fileId = "vault", partIndex = 0, offset = 0, length = 32,
        ),
        AuditEvent(
            "a5", System.currentTimeMillis() - 24 * MINUTE, AuditLevel.Error, AuditCategory.Files,
            "Falha ao decodificar parte 7: HMAC inválido", "/Vídeos/demo-4k.mp4", 14,
            hmac = "deadbeefdeadbeef", merkleRoot = "feedfacefeedface", blockIndex = 8838,
            fileId = "f_91cd02", partIndex = 7, offset = 14_680_064, length = 2_097_152,
        ),
        AuditEvent(
            "a6", System.currentTimeMillis() - 35 * MINUTE, AuditLevel.Critical, AuditCategory.Error,
            "Divergência de Merkle root — índice remoto rejeitado", "indice-v3.bin", 240,
            hmac = "0000000000000000", merkleRoot = "ffffffffffffffff", blockIndex = 8837,
            fileId = "f_2f8a1c", partIndex = 0, offset = 0, length = 8_112_000,
        ),
    )

    fun initialLogs(): List<LogEntry> {
        val now = System.currentTimeMillis()
        val base = listOf(
            LogLevel.Info to "App iniciado — versão 1.0.0 (debug)",
            LogLevel.Ok to "TDLib carregada; sessão restaurada",
            LogLevel.Info to "Cofre desbloqueado com biometria",
            LogLevel.Info to "SyncScheduler: próxima execução em 60 min",
            LogLevel.Ok to "Índice local carregado (8.842 blocos)",
            LogLevel.Warn to "FLOOD_WAIT_31 em uploadPart; backoff aplicado",
            LogLevel.Info to "TransferManager: concorrência de upload = 3",
            LogLevel.Error to "HMAC inválido na parte 7 de demo-4k.mp4",
            LogLevel.Ok to "Merkle root validado (8.842 blocos)",
            LogLevel.Info to "PreviewScreen: abrindo contrato-final.pdf",
        )
        return base.mapIndexed { index, (level, msg) ->
            LogEntry(
                id = index.toLong(),
                timestamp = now - (base.size - index) * 7_000L,
                level = level,
                tag = when (level) {
                    LogLevel.Ok -> "crypto"
                    LogLevel.Info -> "app"
                    LogLevel.Warn -> "network"
                    LogLevel.Error -> "files"
                },
                message = msg,
                thread = if (index % 2 == 0) "main" else "io-${index % 3}",
            )
        }
    }

    fun previewFor(msgId: Long, name: String?, mime: String?): PreviewItem {
        val resolvedName = name ?: when (msgId) {
            1L -> "IMG_20261202_184501.jpg"
            2L -> "demo-4k.mp4"
            3L -> "contrato-final.pdf"
            else -> "arquivo.bin"
        }
        val kind = when {
            mime?.startsWith("image") == true || resolvedName.endsWith(".jpg") || resolvedName.endsWith(".png") -> PreviewKind.Image
            mime?.startsWith("video") == true || resolvedName.endsWith(".mp4") -> PreviewKind.Video
            mime?.contains("pdf") == true || resolvedName.endsWith(".pdf") -> PreviewKind.Pdf
            mime?.startsWith("audio") == true -> PreviewKind.Audio
            else -> PreviewKind.Other
        }
        return PreviewItem(
            msgId = msgId,
            name = resolvedName,
            kind = kind,
            mimeType = mime ?: when (kind) {
                PreviewKind.Image -> "image/jpeg"
                PreviewKind.Video -> "video/mp4"
                PreviewKind.Pdf -> "application/pdf"
                PreviewKind.Audio -> "audio/mpeg"
                PreviewKind.Other -> "application/octet-stream"
            },
            sizeBytes = when (kind) {
                PreviewKind.Image -> 4_812_332
                PreviewKind.Video -> 184_221_334
                PreviewKind.Pdf -> 2_411_724
                else -> 512_000
            },
            durationSeconds = if (kind == PreviewKind.Video) 214 else 0,
            pages = if (kind == PreviewKind.Pdf) 42 else 0,
            chatTitle = "TeleVault Drive",
        )
    }
}
