package com.televault.ui.login

import java.io.File
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Regressao M1 (Watchtower, gate Fase 1): o estado do formulario de login
 * (telefone, codigo e senha 2FA) NAO pode usar `rememberSaveable`, porque o
 * saved-instance-state vai para o Bundle e e gravado em disco em process
 * death — a senha 2FA ficaria em texto claro persistida.
 *
 * A regra e sobre estado de Composable (nao ha como exercitar process death
 * em teste JVM), entao o teste inspeciona a fonte: e o mesmo criterio que o
 * AGENTS.md admite para comportamento que so a plataforma provoca.
 */
class LoginCredentialStateTest {

    private val loginScreenSource: String by lazy {
        val candidates = listOf(
            File("src/main/java/com/televault/ui/login/LoginScreen.kt"),
            File("app/src/main/java/com/televault/ui/login/LoginScreen.kt"),
        )
        candidates.firstOrNull { it.exists() }?.readText()
            ?: error("LoginScreen.kt nao encontrado a partir de ${File(".").absolutePath}")
    }

    private fun declarationOf(field: String): String =
        loginScreenSource.lineSequence()
            .firstOrNull { it.trimStart().startsWith("var $field by") }
            ?: error("Declaracao de '$field' nao encontrada em LoginScreen.kt")

    @Test fun `senha 2FA nao usa rememberSaveable`() {
        val declaration = declarationOf("password2fa")
        assertFalse(
            "M1: password2fa nao pode usar rememberSaveable (Bundle/saved-instance-state)",
            declaration.contains("rememberSaveable"),
        )
        assertTrue(
            "M1: password2fa deve usar remember { mutableStateOf(...) }",
            declaration.contains("remember {"),
        )
    }

    @Test fun `telefone e codigo de login nao usam rememberSaveable`() {
        listOf("phone", "code").forEach { field ->
            val declaration = declarationOf(field)
            assertFalse(
                "M1: $field nao pode usar rememberSaveable",
                declaration.contains("rememberSaveable"),
            )
            assertTrue(
                "M1: $field deve usar remember { mutableStateOf(...) }",
                declaration.contains("remember {"),
            )
        }
    }
}
