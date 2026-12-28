package com.televault.ui.vault

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test

/**
 * Item 3 da matriz (deltas §3): "Trocar senha" existe como botão e dialog.
 * Regressão: o fluxo recusa senha atual curta, recusa nova senha fora da
 * política (mín. 8) ou confirmação divergente e, no caminho feliz, só anuncia
 * sucesso depois do delay do cofre (busy volta a false).
 */
@OptIn(ExperimentalCoroutinesApi::class)
class VaultChangePasswordTest {

    @Before fun setUp() = Dispatchers.setMain(UnconfinedTestDispatcher())
    @After fun tearDown() = Dispatchers.resetMain()

    @Test
    fun `senha atual curta e recusada sem sucesso`() {
        val vm = VaultViewModel()
        vm.changePassword("123", "novasenha123", "novasenha123")
        assertEquals("Senha atual incorreta", vm.state.value.error)
        assertNull(vm.state.value.successMessage)
    }

    @Test
    fun `nova senha curta ou divergente e recusada`() {
        val vm = VaultViewModel()
        vm.changePassword("senhaAtual1", "curta", "curta")
        assertEquals("A senha deve ter no mínimo 8 caracteres", vm.state.value.error)
        vm.changePassword("senhaAtual1", "novasenha123", "outrasenha123")
        assertEquals("As senhas não conferem", vm.state.value.error)
    }

    @Test
    fun `troca valida anuncia sucesso e limpa busy`() = runTest {
        val vm = VaultViewModel()
        vm.changePassword("senhaAtual1", "novasenha123", "novasenha123")
        advanceTimeBy(1_000)
        runCurrent()
        assertEquals("Senha alterada com sucesso", vm.state.value.successMessage)
        assertEquals(false, vm.state.value.busy)
        assertNull(vm.state.value.error)
    }

    @Test
    fun `consumir mensagem limpa sucesso e erro`() {
        val vm = VaultViewModel()
        vm.changePassword("123", "novasenha123", "novasenha123")
        assertNotNull(vm.state.value.error)
        vm.consumeMessage()
        assertNull(vm.state.value.error)
        assertNull(vm.state.value.successMessage)
    }
}
