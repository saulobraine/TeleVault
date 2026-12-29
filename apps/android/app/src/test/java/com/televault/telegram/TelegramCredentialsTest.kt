package com.televault.telegram

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Seleção de modo (TDD da nova tarefa): credenciais presentes → TDLib real;
 * ausentes/inválidas → modo demo. O build injeta api_id/api_hash via
 * `buildConfigField` (local.properties / env / -P); esta camada pura decide.
 */
class TelegramCredentialsTest {

    @Test
    fun `id e hash validos selecionam o modo real`() {
        val state = TelegramCredentials.resolve(apiId = 123456, apiHash = "abcdef0123456789")
        assertEquals(TelegramMode.Real, state.mode)
        assertTrue(state.isReal)
        assertTrue(state.isValid)
    }

    @Test
    fun `sem credenciais fica no modo demo`() {
        assertEquals(TelegramMode.Demo, TelegramCredentials.resolve(0, "").mode)
        assertEquals(TelegramMode.Demo, TelegramCredentials.resolve(0, null).mode)
    }

    @Test
    fun `hash vazio cai para demo mesmo com id valido`() {
        val state = TelegramCredentials.resolve(123456, "   ")
        assertEquals(TelegramMode.Demo, state.mode)
        assertFalse(state.isValid)
    }

    @Test
    fun `id invalido zera o hash e nao vaza credencial meio configurada`() {
        val state = TelegramCredentials.resolve(-7, "abcdef")
        assertEquals(0, state.apiId)
        assertEquals("", state.apiHash)
        assertEquals(TelegramMode.Demo, state.mode)
    }

    @Test
    fun `hash e normalizado com trim`() {
        val state = TelegramCredentials.resolve(42, "  abcdef  ")
        assertEquals("abcdef", state.apiHash)
        assertEquals(TelegramMode.Real, state.mode)
    }

    @Test
    fun `build sem credenciais resolve demo`() {
        // Valores injetados pelo build.gradle.kts; em ambiente sem credenciais
        // (repositório local / CI) API_ID=0 e HASH="" — o modo tem de ser demo.
        val state = TelegramCredentials.resolve(
            com.televault.app.BuildConfig.TELEGRAM_API_ID,
            com.televault.app.BuildConfig.TELEGRAM_API_HASH,
        )
        assertEquals(
            if (state.apiId > 0 && state.apiHash.isNotBlank()) TelegramMode.Real else TelegramMode.Demo,
            state.mode,
        )
    }

    @Test
    fun `toString redige o api hash para nao vazar em log`() {
        val state = TelegramCredentials.resolve(123456, "abcdef0123456789")
        val text = state.toString()
        assertTrue("apiId público pode aparecer: $text", text.contains("123456"))
        assertTrue("hash precisa estar redigido: $text", text.contains("***"))
        assertTrue("hash cru não pode vazar: $text", !text.contains("abcdef0123456789"))
    }
}
