package com.televault.index

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.Locale

/**
 * Erro de índice com `code` equivalente ao `Object.assign(new Error(...), {code})`
 * do desktop (`ENOENT`, `EEXIST`, `ENOTDIR`, `EISDIR`, `EPERM`, `EINVAL`).
 */
class IndexException(message: String, val code: String) : RuntimeException(message)

/**
 * Port Kotlin de `src/index-store/paths.ts`. Normaliza e indexa caminhos do
 * disco virtual; a chave é sempre minúscula para casar com o desktop.
 */
object IndexPaths {
    fun normalize(p: Any?): String {
        val raw = (p?.toString() ?: "/").replace('\\', '/')
        val parts = ArrayList<String>()
        for (seg in raw.split('/')) {
            when {
                seg.isEmpty() || seg == "." -> Unit
                seg == ".." -> if (parts.isNotEmpty()) parts.removeAt(parts.size - 1)
                else -> parts.add(seg)
            }
        }
        return "/" + parts.joinToString("/")
    }

    fun keyOf(p: Any?): String = normalize(p).lowercase(Locale.ROOT)

    fun parentOf(p: Any?): String {
        val n = normalize(p)
        val idx = n.lastIndexOf('/')
        return if (idx <= 0) "/" else n.substring(0, idx)
    }

    fun baseOf(p: Any?): String {
        val n = normalize(p)
        return n.substring(n.lastIndexOf('/') + 1)
    }

    fun partTag(part: JSONObject): String {
        val chat = part.optJSONObject("chat") ?: return "tdc:${part.optLong("msgId")}"
        val type = chat.optString("type")
        val kind = when (type) {
            "self" -> "self"
            "channel" -> "c"
            "chat" -> "g"
            else -> "u"
        }
        val scope = if (type == "self") "self" else "$kind${chat.opt("id")}"
        return "$scope:${part.optLong("msgId")}"
    }
}

/**
 * Port Kotlin de `src/index-store` do desktop. Os nós são `JSONObject` (mesmo
 * shape de `indice.json`) para preservar campos desconhecidos e garantir
 * interoperabilidade Windows <-> Android: o Android relê e regrava exatamente
 * as mesmas chaves.
 */
class IndexStore(private val file: File) {

    /** Nós por chave minúscula de caminho normalizado. */
    val nodes: MutableMap<String, JSONObject> = LinkedHashMap()

    /** Filhos por chave de diretório. */
    val children: MutableMap<String, MutableSet<String>> = LinkedHashMap()

    var rev: Int = 0
    var meta: JSONObject = JSONObject()
    var onChange: (() -> Unit)? = null

    data class Stats(val files: Int, val dirs: Int, val bytes: Long)

    init { reset() }

    private fun reset() {
        nodes.clear()
        children.clear()
        meta = JSONObject()
        val now = System.currentTimeMillis()
        nodes["/"] = JSONObject().put("path", "/").put("type", "dir").put("mtime", now).put("ctime", now)
        children["/"] = linkedSetOf()
    }

    // ---------------------------------------------------------- persistência

    fun load(): Boolean = try {
        fromJson(JSONObject(file.readText()))
        true
    } catch (_: Exception) {
        false
    }

    fun fromJson(data: JSONObject) {
        reset()
        rev = data.optInt("rev", 0)
        meta = data.optJSONObject("meta") ?: JSONObject()
        val arr = data.optJSONArray("nodes") ?: JSONArray()
        val list = (0 until arr.length())
            .map { arr.getJSONObject(it) }
            .sortedBy { it.optString("path").length }
        for (node in list) if (node.optString("path") != "/") insert(node)
    }

    fun toJson(): JSONObject {
        val safeMeta = JSONObject(meta.toString()) // cópia profunda
        safeMeta.optJSONObject("vault")?.remove("masterKey")
        val arr = JSONArray()
        for (n in nodes.values) arr.put(n)
        return JSONObject()
            .put("app", "televault")
            .put("version", 1)
            .put("rev", rev)
            .put("savedAt", System.currentTimeMillis())
            .put("nodes", arr)
            .put("meta", safeMeta)
    }

    fun saveNow() {
        file.parentFile?.mkdirs()
        val tmp = File(file.parentFile, file.name + ".tmp")
        tmp.writeText(toJson().toString())
        if (!tmp.renameTo(file)) {
            file.writeText(tmp.readText())
            tmp.delete()
        }
    }

    // ponytail: gravação síncrona a cada mudança. Se o índice crescer e o I/O
    // virar gargalo, reintroduza o debounce de 500 ms do desktop.

    fun changed() {
        rev++
        saveNow()
        onChange?.invoke()
    }

    // ------------------------------------------------------------- estrutura

    fun get(p: Any?): JSONObject? = nodes[IndexPaths.keyOf(p)]

    fun list(p: Any?): List<JSONObject> =
        children[IndexPaths.keyOf(p)]?.mapNotNull { nodes[it] } ?: emptyList()

    private fun insert(node: JSONObject) {
        val k = IndexPaths.keyOf(node.getString("path"))
        val parentPath = IndexPaths.parentOf(node.getString("path"))
        val pk = IndexPaths.keyOf(parentPath)
        if (!nodes.containsKey(pk)) mkdirp(parentPath, true)
        nodes[k] = node
        children.getOrPut(pk) { linkedSetOf() }.add(k)
        if (node.optString("type") == "dir" && !children.containsKey(k)) children[k] = linkedSetOf()
    }

    fun mkdirp(p: Any?, silent: Boolean = false): JSONObject {
        val n = IndexPaths.normalize(p)
        if (n == "/") return requireNotNull(nodes["/"]) { "nó raiz ausente (reset não executado)" }
        get(n)?.let {
            if (it.optString("type") != "dir") throw IndexException("Existe um arquivo com esse nome", "ENOTDIR")
            return it
        }
        mkdirp(IndexPaths.parentOf(n), true)
        val now = System.currentTimeMillis()
        val node = JSONObject().put("path", n).put("type", "dir").put("mtime", now).put("ctime", now)
        insert(node)
        if (silent) rev++ else changed()
        return node
    }

    fun mkdir(p: Any?): JSONObject {
        val n = IndexPaths.normalize(p)
        if (get(n) != null) throw IndexException("Já existe", "EEXIST")
        requireParentDir(n, "Pasta pai não existe")
        val node = mkdirp(n, true)
        changed()
        return node
    }

    private fun requireParentDir(normalizedPath: String, message: String): JSONObject {
        val parent = get(IndexPaths.parentOf(normalizedPath))
        if (parent == null || parent.optString("type") != "dir") throw IndexException(message, "ENOENT")
        return parent
    }

    fun putFile(
        p: Any?,
        size: Long? = null,
        parts: JSONArray? = null,
        mtime: Long? = null,
        fileId: String? = null,
        wrappedKey: Any? = null,
    ): JSONArray {
        val n = IndexPaths.normalize(p)
        requireParentDir(n, "Pasta pai não existe")
        val old = get(n)
        if (old != null && old.optString("type") == "dir") throw IndexException("É uma pasta", "EISDIR")
        val now = System.currentTimeMillis()
        val node = JSONObject()
            .put("path", old?.optString("path") ?: n)
            .put("type", "file")
            .put("mtime", mtime ?: now)
            .put("ctime", old?.optLong("ctime") ?: now)
        if (size != null) node.put("size", size)
        if (parts != null) node.put("parts", parts)
        if (fileId != null) node.put("fileId", fileId)
        if (wrappedKey != null) node.put("wrappedKey", wrappedKey)
        if (old != null) nodes[IndexPaths.keyOf(n)] = node else insert(node)
        changed()
        return old?.optJSONArray("parts") ?: JSONArray()
    }

    fun remove(p: Any?): JSONArray {
        val k = IndexPaths.keyOf(p)
        if (k == "/") throw IndexException("Não pode apagar a raiz", "EPERM")
        val node = nodes[k] ?: throw IndexException("Não encontrado", "ENOENT")
        val removed = JSONArray()
        removeSubtree(k, removed)
        children[IndexPaths.keyOf(IndexPaths.parentOf(node.getString("path")))]?.remove(k)
        changed()
        return removed
    }

    fun move(from: Any?, to: Any?, overwrite: Boolean = false): JSONArray {
        val src = get(from) ?: throw IndexException("Origem não existe", "ENOENT")
        val dst = IndexPaths.normalize(to)
        if (IndexPaths.keyOf(dst) == IndexPaths.keyOf(from) && src.getString("path") == dst) return JSONArray()
        assertNotSelfDescendant(from, dst)
        requireParentDir(dst, "Pasta destino não existe")
        val removed = removeConflictIfAllowed(from, dst, overwrite)
        relocateSubtree(from, src.getString("path"), dst)
        changed()
        return removed
    }

    fun copy(from: Any?, to: Any?, overwrite: Boolean = false): JSONArray {
        val src = get(from) ?: throw IndexException("Origem não existe", "ENOENT")
        val dst = IndexPaths.normalize(to)
        val removed = removeTargetIfAllowed(dst, overwrite)
        for (nd in collectSubtree(IndexPaths.keyOf(from))) {
            val cloned = JSONObject(nd.toString())
            cloned.put("path", dst + nd.getString("path").substring(src.getString("path").length))
            insert(cloned)
        }
        changed()
        return removed
    }

    fun usedTags(): Set<String> {
        val tags = linkedSetOf<String>()
        for (node in nodes.values) {
            if (node.optString("type") != "file") continue
            val parts = node.optJSONArray("parts") ?: continue
            for (i in 0 until parts.length()) tags.add(IndexPaths.partTag(parts.getJSONObject(i)))
        }
        return tags
    }

    fun stats(): Stats {
        var files = 0
        var dirs = 0
        var bytes = 0L
        for (node in nodes.values) {
            if (node.optString("type") == "file") {
                files++
                bytes += node.optLong("size")
            } else {
                dirs++
            }
        }
        return Stats(files, dirs - 1, bytes)
    }

    // ------------------------------------------------------- álgebra da árvore

    private fun removeSubtree(key: String, removed: JSONArray) {
        val nd = nodes[key] ?: return
        val isDir = nd.optString("type") == "dir"
        if (isDir) {
            for (childKey in (children[key] ?: emptySet()).toList()) removeSubtree(childKey, removed)
        } else {
            val parts = nd.optJSONArray("parts")
            if (parts != null) for (i in 0 until parts.length()) removed.put(parts.get(i))
        }
        nodes.remove(key)
        children.remove(key)
    }

    private fun collectSubtree(key: String, items: MutableList<JSONObject> = mutableListOf()): MutableList<JSONObject> {
        val nd = nodes[key] ?: return items
        items.add(nd)
        if (nd.optString("type") != "dir") return items
        for (childKey in children[key] ?: emptySet()) collectSubtree(childKey, items)
        return items
    }

    private fun assertNotSelfDescendant(from: Any?, dst: String) {
        val dstKey = IndexPaths.keyOf(dst)
        val srcKey = IndexPaths.keyOf(from)
        if ("$dstKey/".startsWith("$srcKey/") && dstKey != srcKey) {
            throw IndexException("Não pode mover para dentro de si mesmo", "EINVAL")
        }
    }

    private fun relocateSubtree(from: Any?, srcPath: String, dst: String) {
        val srcKey = IndexPaths.keyOf(from)
        val items = collectSubtree(srcKey)
        for (nd in items) {
            nodes.remove(IndexPaths.keyOf(nd.getString("path")))
            children.remove(IndexPaths.keyOf(nd.getString("path")))
        }
        children[IndexPaths.keyOf(IndexPaths.parentOf(srcPath))]?.remove(srcKey)
        for (nd in items) {
            nd.put("path", dst + nd.getString("path").substring(srcPath.length))
            insert(nd)
        }
    }

    private fun removeConflictIfAllowed(from: Any?, dst: String, overwrite: Boolean): JSONArray {
        val existing = get(dst)
        if (existing == null || IndexPaths.keyOf(dst) == IndexPaths.keyOf(from)) return JSONArray()
        if (!overwrite) throw IndexException("Destino existe", "EEXIST")
        return remove(dst)
    }

    private fun removeTargetIfAllowed(dst: String, overwrite: Boolean): JSONArray {
        if (get(dst) == null) return JSONArray()
        if (!overwrite) throw IndexException("Destino existe", "EEXIST")
        return remove(dst)
    }
}
