package com.televault.app

import android.database.Cursor
import android.database.MatrixCursor
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.DocumentsProvider
import com.televault.vault.VaultSessionRegistry
import java.io.File
import java.io.FileNotFoundException

/**
 * Expõe o cofre como árvore de documentos (SAF) — o equivalente Android da
 * unidade de disco do desktop. Só serve conteúdo com o cofre desbloqueado na
 * app (a master key vive em memória); caso contrário, lança FileNotFoundException.
 */
class TeleVaultDocumentsProvider : DocumentsProvider() {

    override fun onCreate(): Boolean = true

    override fun queryRoots(projection: Array<out String>?): Cursor {
        val cursor = MatrixCursor(projection ?: DEFAULT_ROOT_PROJECTION)
        val row = cursor.newRow()
        row.add(DocumentsContract.Root.COLUMN_ROOT_ID, ROOT_ID)
        row.add(DocumentsContract.Root.COLUMN_DOCUMENT_ID, ROOT_DOCUMENT_ID)
        row.add(DocumentsContract.Root.COLUMN_TITLE, "TeleVault")
        row.add(DocumentsContract.Root.COLUMN_FLAGS, DocumentsContract.Root.FLAG_LOCAL_ONLY)
        row.add(DocumentsContract.Root.COLUMN_MIME_TYPES, "*/*")
        return cursor
    }

    override fun queryDocument(documentId: String, projection: Array<out String>?): Cursor {
        val cursor = MatrixCursor(projection ?: DEFAULT_DOCUMENT_PROJECTION)
        includeFile(cursor, documentId)
        return cursor
    }

    override fun queryChildDocuments(
        parentDocumentId: String,
        projection: Array<out String>?,
        sortOrder: String?,
    ): Cursor {
        val cursor = MatrixCursor(projection ?: DEFAULT_DOCUMENT_PROJECTION)
        for (node in session()?.children(parentDocumentId) ?: emptyList()) {
            includeNode(cursor, node.getString("path"), node.optString("type"))
        }
        return cursor
    }

    override fun openDocument(
        documentId: String,
        mode: String,
        signal: CancellationSignal?,
    ): ParcelFileDescriptor {
        val active = session() ?: throw FileNotFoundException("Cofre bloqueado")
        if (mode != "r") throw FileNotFoundException("Somente leitura")
        val bytes = try {
            active.readFile(documentId)
        } catch (e: Exception) {
            throw FileNotFoundException(e.message)
        }
        // Teto de disco: janela de 64 arquivos saf-* mais recentes; abrir um
        // documento apaga os excedentes (semantica = mesmo caminho de leitura).
        val cacheDir = requireNotNull(context) { "provider sem contexto" }.cacheDir
        cacheDir.listFiles { f -> f.name.startsWith("saf-") }
            ?.sortedByDescending { it.lastModified() }
            ?.drop(63)
            ?.forEach { runCatching { it.delete() } }
        val tmp = File(cacheDir, "saf-" + documentId.trim('/').replace('/', '_'))
        tmp.writeBytes(bytes)
        return ParcelFileDescriptor.open(tmp, ParcelFileDescriptor.MODE_READ_ONLY)
    }

    private fun includeFile(cursor: MatrixCursor, documentId: String) {
        val node = session()?.node(documentId)
        includeNode(cursor, documentId, node?.optString("type") ?: "file")
    }

    private fun includeNode(cursor: MatrixCursor, documentId: String, type: String) {
        val row = cursor.newRow()
        row.add(DocumentsContract.Document.COLUMN_DOCUMENT_ID, documentId)
        val name = documentId.trimEnd('/').substringAfterLast('/')
        row.add(DocumentsContract.Document.COLUMN_DISPLAY_NAME, name)
        if (type == "dir") {
            row.add(DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.MIME_TYPE_DIR)
            row.add(DocumentsContract.Document.COLUMN_FLAGS, 0)
            row.add(DocumentsContract.Document.COLUMN_SIZE, 0)
        } else {
            row.add(DocumentsContract.Document.COLUMN_MIME_TYPE, "application/octet-stream")
            row.add(DocumentsContract.Document.COLUMN_FLAGS, DocumentsContract.Document.FLAG_SUPPORTS_THUMBNAIL)
            row.add(DocumentsContract.Document.COLUMN_SIZE, session()?.node(documentId)?.optLong("size") ?: 0L)
        }
    }

    private fun session() = VaultSessionRegistry.current

    private companion object {
        const val ROOT_ID = "televault"
        const val ROOT_DOCUMENT_ID = "/"
        val DEFAULT_ROOT_PROJECTION = arrayOf(
            DocumentsContract.Root.COLUMN_ROOT_ID,
            DocumentsContract.Root.COLUMN_DOCUMENT_ID,
            DocumentsContract.Root.COLUMN_TITLE,
            DocumentsContract.Root.COLUMN_FLAGS,
            DocumentsContract.Root.COLUMN_MIME_TYPES,
        )
        val DEFAULT_DOCUMENT_PROJECTION = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE,
            DocumentsContract.Document.COLUMN_FLAGS,
        )
    }
}
