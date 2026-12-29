package com.televault.ui.audit

import com.televault.ui.model.AuditCategory
import com.televault.ui.model.AuditEvent
import org.junit.Assert.assertEquals
import org.junit.Test
import java.util.Calendar

class AuditPeriodTest {

    private fun event(id: String, atMs: Long) = AuditEvent(
        id = id,
        level = com.televault.ui.model.AuditLevel.Info,
        category = AuditCategory.Index,
        message = "evento $id",
        timestamp = atMs,
    )

    private fun startOfToday(nowMs: Long): Long {
        val cal = Calendar.getInstance()
        cal.timeInMillis = nowMs
        cal.set(Calendar.HOUR_OF_DAY, 0)
        cal.set(Calendar.MINUTE, 0)
        cal.set(Calendar.SECOND, 0)
        cal.set(Calendar.MILLISECOND, 0)
        return cal.timeInMillis
    }

    private val hour = 3_600_000L
    private val day = 24 * hour

    @Test
    fun `ultimas 24h e uma janela movel de 24 horas`() {
        // M3 (review): o rótulo "Últimas 24h" agora filtra 24h reais a partir
        // de `now` (não o dia do calendário).
        val now = 1_700_000_000_000L
        val events = listOf(
            event("1h", now - hour),
            event("23h", now - 23 * hour),
            event("25h", now - 25 * hour),
        )
        val result = filterEventsByPeriod(events, AuditPeriod.Last24Hours, now)
        assertEquals(listOf("1h", "23h"), result.map { it.id })
    }

    @Test
    fun `sete dias e trinta dias respeitam a janela`() {
        val midnight = startOfToday(System.currentTimeMillis())
        val now = midnight + hour
        val events = listOf(
            event("recente", now - 25 * hour),
            event("oito-dias", now - 8 * day),
            event("trinta-e-um-dias", now - 31 * day),
        )
        assertEquals(listOf("recente"), filterEventsByPeriod(events, AuditPeriod.Last7Days, now).map { it.id })
        assertEquals(
            listOf("recente", "oito-dias"),
            filterEventsByPeriod(events, AuditPeriod.Last30Days, now).map { it.id },
        )
    }

    @Test
    fun `ultima hora e janela de sessenta minutos`() {
        val now = 1_700_000_000_000L
        val events = listOf(
            event("dentro", now - 30 * 60_000L),
            event("fora", now - 90 * 60_000L),
        )
        assertEquals(
            listOf("dentro"),
            filterEventsByPeriod(events, AuditPeriod.LastHour, now).map { it.id },
        )
    }

    @Test
    fun `opcoes do dropdown de periodo seguem a spec`() {
        assertEquals(
            listOf(AuditPeriod.LastHour, AuditPeriod.Last24Hours, AuditPeriod.Last7Days, AuditPeriod.Last30Days),
            AuditPeriodOptions,
        )
        assertEquals("Últimas 24h", AuditPeriod.Last24Hours.label)
    }

    @Test
    fun `tudo mantem todos os eventos`() {
        val midnight = startOfToday(System.currentTimeMillis())
        val now = midnight + hour
        val events = listOf(event("a", now - 90 * day), event("b", now))
        assertEquals(events, filterEventsByPeriod(events, AuditPeriod.All, now))
    }
}
