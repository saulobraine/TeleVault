package com.televault.telegram

import android.content.ContextWrapper
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * TDD da tarefa de credenciais: a factory só constrói o TDLib real quando as
 * credenciais são válidas; sem elas devolve null (modo demo) sem tocar em
 * TDLib nem no contexto — é o que roda em CI/emulador sem credenciais.
 */
class TelegramPortFactoryTest {

    @Test
    fun `modeFor espelha a resolucao de credenciais`() {
        assertEquals(TelegramMode.Real, TelegramPortFactory.modeFor(123, "hash"))
        assertEquals(TelegramMode.Demo, TelegramPortFactory.modeFor(0, "hash"))
        assertEquals(TelegramMode.Demo, TelegramPortFactory.modeFor(123, ""))
        assertEquals(TelegramMode.Demo, TelegramPortFactory.modeFor(-1, "hash"))
    }

    @Test
    fun `create devolve null em modo demo sem credenciais`() {
        TelegramPortFactory.resetForTest()
        val context = ContextWrapper(null)
        assertNull(TelegramPortFactory.create(context, apiId = 0, apiHash = ""))
        assertNull(TelegramPortFactory.create(context, apiId = 0, apiHash = "hash"))
        assertNull(TelegramPortFactory.create(context, apiId = 98765, apiHash = "   "))
    }

    @Test
    fun `create default le BuildConfig e em CI sem credenciais e demo`() {
        TelegramPortFactory.resetForTest()
        val fromBuild = TelegramPortFactory.modeFor(
            com.televault.app.BuildConfig.TELEGRAM_API_ID,
            com.televault.app.BuildConfig.TELEGRAM_API_HASH,
        )
        if (fromBuild == TelegramMode.Demo) {
            assertNull(TelegramPortFactory.create(ContextWrapper(null)))
        }
    }
}
