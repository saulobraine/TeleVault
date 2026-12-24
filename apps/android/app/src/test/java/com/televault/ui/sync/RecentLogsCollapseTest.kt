package com.televault.ui.sync

import com.televault.ui.model.LogEntry
import com.televault.ui.model.LogLevel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Item 5 da matriz (deltas §5): o card "Logs recentes" passou a ser
 * colapsável — fechado não mostra linhas, aberto mostra até 5 em mono.
 */
class RecentLogsCollapseTest {

    private fun entries(count: Int) = (0 until count).map { index ->
        LogEntry(
            id = index.toLong(),
            timestamp = 1_700_000_000_000L + index,
            level = LogLevel.Info,
            tag = "sync",
            thread = "main",
            message = "evento $index",
        )
    }

    @Test
    fun `colapsado nao mostra linhas`() {
        assertTrue(visibleRecentLogs(entries(8), expanded = false).isEmpty())
    }

    @Test
    fun `expandido mostra no maximo cinco linhas`() {
        assertEquals(5, visibleRecentLogs(entries(8), expanded = true).size)
    }

    @Test
    fun `expandido com menos de cinco mantem a lista inteira`() {
        assertEquals(3, visibleRecentLogs(entries(3), expanded = true).size)
    }

    @Test
    fun `expandido sem eventos fica vazio`() {
        assertTrue(visibleRecentLogs(emptyList(), expanded = true).isEmpty())
    }
}
