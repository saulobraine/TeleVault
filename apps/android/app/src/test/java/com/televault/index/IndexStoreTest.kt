package com.televault.index

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * Testes do port do índice. Além do comportamento da árvore, valida que o
 * JSON gravado casa com o shape do desktop (`app=televault`, campos de nó
 * preservados e `meta.vault.masterKey` removido) — condição de interop.
 */
class IndexStoreTest {

    @get:Rule
    val tmp = TemporaryFolder()

    private fun store(): IndexStore = IndexStore(tmp.newFile("indice.json"))

    private fun parts(msgId: Long, size: Long): JSONArray =
        JSONArray().put(JSONObject().put("msgId", msgId).put("size", size).put("encSize", size))

    @Test
    fun mkdirp_creates_parents_and_lists() {
        val s = store()
        s.mkdirp("/a/b")
        s.putFile("/a/b/c.txt", size = 10, parts = parts(1, 10))
        assertNotNull(s.get("/a/b/c.txt"))
        assertNotNull(s.get("/a"))
        assertEquals(1, s.list("/a/b").size)
        assertEquals(IndexStore.Stats(files = 1, dirs = 2, bytes = 10), s.stats())
    }

    @Test
    fun save_and_load_round_trips_unknown_fields() {
        val s = store()
        s.putFile("/doc.txt", size = 5, parts = parts(7, 5))
        s.get("/doc.txt")!!.put("extraDesktopField", "keep-me")
        s.saveNow()

        val reopened = IndexStore(tmp.root.resolve("indice.json"))
        assertTrue(reopened.load())
        assertEquals("keep-me", reopened.get("/doc.txt")!!.optString("extraDesktopField"))
        assertEquals(s.rev, reopened.rev)
    }

    @Test
    fun desktop_shaped_index_loads() {
        val s = store()
        val desktop = JSONObject()
            .put("app", "televault")
            .put("version", 1)
            .put("rev", 42)
            .put(
                "nodes",
                JSONArray()
                    .put(JSONObject().put("path", "/").put("type", "dir"))
                    .put(JSONObject().put("path", "/Foto").put("type", "dir"))
                    .put(
                        JSONObject().put("path", "/Foto/a.jpg").put("type", "file")
                            .put("size", 1024).put("fileId", "abc").put("parts", parts(99, 1024)),
                    ),
            )
            .put("meta", JSONObject().put("vault", JSONObject().put("kdf", "scrypt")))
        s.fromJson(desktop)
        assertEquals(42, s.rev)
        assertEquals(1024L, s.get("/foto/A.JPG")!!.optLong("size")) // chave case-insensitive
        assertEquals("scrypt", s.meta.getJSONObject("vault").getString("kdf"))
    }

    @Test
    fun serialization_redacts_master_key() {
        val s = store()
        s.meta.put("vault", JSONObject().put("kdf", "scrypt").put("masterKey", "SEGREDO"))
        val out = s.toJson()
        assertEquals("televault", out.getString("app"))
        assertFalse(out.getJSONObject("meta").getJSONObject("vault").has("masterKey"))
    }

    @Test
    fun remove_move_copy_follow_tree_rules() {
        val s = store()
        s.mkdirp("/x")
        s.mkdirp("/y")
        s.putFile("/x/a.txt", size = 1, parts = parts(1, 1))
        s.putFile("/x/b.txt", size = 2, parts = parts(2, 2))

        val removed = s.remove("/x/a.txt")
        assertEquals(1, removed.length())
        assertEquals(1L, removed.getJSONObject(0).getLong("msgId"))

        s.move("/x/b.txt", "/y/b.txt")
        assertNull(s.get("/x/b.txt"))
        assertNotNull(s.get("/y/b.txt"))

        s.copy("/y", "/z")
        assertNotNull(s.get("/z/b.txt"))
    }

    @Test
    fun errors_carry_desktop_codes() {
        val s = store()
        s.putFile("/f.txt", size = 1, parts = parts(1, 1))
        s.mkdir("/d")

        assertEquals("EISDIR", codeOf { s.putFile("/d", size = 1) })
        assertEquals("EEXIST", codeOf { s.mkdir("/d") })
        assertEquals("ENOENT", codeOf { s.remove("/nao/existe") })
        assertEquals("EPERM", codeOf { s.remove("/") })
        assertEquals("EINVAL", codeOf { s.move("/d", "/d/sub") })
    }

    private fun codeOf(block: () -> Unit): String =
        (runCatching(block).exceptionOrNull() as IndexException).code
}
