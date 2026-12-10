package com.televault.ui.login

import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.printToLog
import androidx.compose.ui.test.requestFocus
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.televault.app.MainActivity
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Caminho I (re-aceite S4-5): enxergar a arvore semantica REAL do campo Telefone,
 * que o uiautomator nao expoe.
 *
 * Waiver nomeado ate prova contraria: 'EditText-sem-CD-BOM-2024.10.01' — rotulo
 * presente na arvore (wrapper mergeDescendants+CD), ausente no no focavel.
 *
 * Diagnostico (sem placeholder como finder): arvore via onRoot().printToLog +
 * dump manual dos nos editaveis (merged=false) com todas as properties.
 * O assert final e o criterio: CD/stateDescription com 'Telefone' no no editavel.
 */
@RunWith(AndroidJUnit4::class)
class PhoneFieldSemanticsTest {

    @get:Rule
    val composeRule = createAndroidComposeRule<MainActivity>()

    private fun dumpNode(label: String, node: SemanticsNode): String {
        val cfg = node.config
        fun <T> get(key: androidx.compose.ui.semantics.SemanticsPropertyKey<T>): Any? =
            if (cfg.contains(key)) cfg[key] else "<absent>"
        return "$label id=${node.id} cd=${get(SemanticsProperties.ContentDescription)} " +
            "stateDesc=${get(SemanticsProperties.StateDescription)} " +
            "text=${get(SemanticsProperties.Text)} " +
            "editableText=${get(SemanticsProperties.EditableText)} " +
            "focused=${get(SemanticsProperties.Focused)} " +
            "error=${get(SemanticsProperties.Error)} " +
            "props=${cfg.toString()}"
    }

    @Test
    fun phoneField_editDumpAndAssertLabel() {
        // Arvore semantica completa (merged) — evidencia primaria no logcat.
        composeRule.onRoot().printToLog("PHONE_FIELD_TREE")

        // Nos editaveis na arvore DESMERGIDA (o no que o TalkBack foca).
        val unmerged = composeRule.onAllNodes(
            matcher = androidx.compose.ui.test.SemanticsMatcher.keyIsDefined(SemanticsProperties.EditableText),
            useUnmergedTree = true,
        )
        val nodes = unmerged.fetchSemanticsNodes()
        println("PHONE_EDITABLE_COUNT=${nodes.size}")
        nodes.forEachIndexed { i, node -> println(dumpNode("PHONE_EDITABLE[$i]", node)) }

        // Foco explicito no primeiro editavel (nao depende de placeholder).
        val first = unmerged[0]
        first.requestFocus()
        composeRule.waitForIdle()
        first.assertIsFocused()
        println("PHONE_AFTER_FOCUS ${dumpNode("focused", first.fetchSemanticsNode())}")

        first.performClick()
        val afterClick = first.fetchSemanticsNode()
        println("PHONE_AFTER_CLICK ${dumpNode("afterClick", afterClick)}")

        val cfg = afterClick.config
        val cd: List<String> = if (cfg.contains(SemanticsProperties.ContentDescription)) {
            cfg[SemanticsProperties.ContentDescription]
        } else {
            emptyList()
        }
        val stateDesc: String = if (cfg.contains(SemanticsProperties.StateDescription)) {
            cfg[SemanticsProperties.StateDescription]
        } else {
            ""
        }
        val labelled = cd.any { it.contains("Telefone", ignoreCase = true) } ||
            stateDesc.contains("Telefone", ignoreCase = true)
        assertTrue(
            "EditText Telefone sem CD/stateDescription no no editavel " +
                "(waiver EditText-sem-CD-BOM-2024.10.01 se FAIL aqui): cd=$cd sd='$stateDesc'",
            labelled,
        )
    }
}
