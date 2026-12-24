package com.televault.ui.components

import android.content.Context
import android.content.Intent
import androidx.core.content.FileProvider
import java.io.File

/**
 * Ações de arquivo do modo demo (sem rede e sem perfil real): materializa um
 * arquivo local com o nome do item para compartilhar/baixar de verdade dentro
 * do aparelho. Com o TDLib real (P0), a origem passa a ser o bloco decifrado.
 */
object DemoFileActions {

    fun writeDemoFile(context: Context, name: String, mimeType: String?): File {
        val dir = File(context.cacheDir, "demo-files").apply { mkdirs() }
        // B1: o nome chega de deep link/item e não pode escapar do cache.
        val safeName = SafeName.sanitize(name)
        val file = File(dir, safeName)
        if (!file.exists()) {
            file.writeBytes(demoBytes(safeName, mimeType))
        }
        return file
    }

    fun demoBytes(name: String, mimeType: String?): ByteArray =
        ("TeleVault demo — $name\n(modo demonstração, sem rede)\n").toByteArray(Charsets.UTF_8)

    fun share(context: Context, file: File, mimeType: String?) {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
        val intent = Intent(Intent.ACTION_SEND).apply {
            type = mimeType?.takeIf { it.isNotBlank() } ?: "*/*"
            putExtra(Intent.EXTRA_STREAM, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        context.startActivity(Intent.createChooser(intent, "Compartilhar"))
    }

    fun download(context: Context, file: File): File {
        val base = context.getExternalFilesDir(null) ?: context.cacheDir
        val dir = File(base, "Download").apply { mkdirs() }
        val target = File(dir, file.name)
        file.copyTo(target, overwrite = true)
        return target
    }
}
