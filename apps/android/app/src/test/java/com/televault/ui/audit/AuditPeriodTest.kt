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
    fun `hoje mantem apenas eventos de hoje`() {
        val midnight = startOfToday(System.currentTimeMillis())
        val now = midnight + hour
        val events = listOf(
            event("agora", now),
            event("meia-noite", midnight),
            event("ontem", midnight - 1),
        )
        val result = filterEventsByPeriod(events, AuditPeriod.Today, now)
        assertEquals(listOf("agora", "meia-noite"), result.map { it.id })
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
    fun `tudo mantem todos os eventos`() {
        val midnight = startOfToday(System.currentTimeMillis())
        val now = midnight + hour
        val events = listOf(event("a", now - 90 * day), event("b", now))
        assertEquals(events, filterEventsByPeriod(events, AuditPeriod.All, now))
    }
}
