package com.televault.ui.vault

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Item 3 da matriz (deltas §3): a zona de risco só libera a remoção do
 * cofre com o texto exato `REMOVER` — sem variação de caixa, sem espaço
 * sobrando. O predicado é o mesmo que habilita o botão destrutivo e marca
 * o erro do campo; tê-lo em função pura evita que a regra vaze para dentro
 * do composable (onde não há teste JVM).
 */
class VaultRemovalTest {

    @Test
    fun `texto exato REMOVER libera a remocao`() {
        assertTrue(canConfirmVaultRemoval("REMOVER"))
    }

    @Test
    fun `caixa diferente nao libera a remocao`() {
        assertFalse(canConfirmVaultRemoval("remover"))
        assertFalse(canConfirmVaultRemoval("Remover"))
    }

    @Test
    fun `espacos ou prefixo nao liberam a remocao`() {
        assertFalse(canConfirmVaultRemoval(" REMOVER"))
        assertFalse(canConfirmVaultRemoval("REMOVER "))
        assertFalse(canConfirmVaultRemoval("REMOV"))
    }

    @Test
    fun `campo vazio nao libera a remocao`() {
        assertFalse(canConfirmVaultRemoval(""))
    }

    @Test
    fun `remover o cofre zera o estado para NoVault`() {
        val vm = VaultViewModel()
        vm.removeVault()
        val state = vm.state.value
        assertTrue(state.status == VaultViewModel.Status.NoVault)
        assertTrue(!state.biometricEnabled)
    }
}
