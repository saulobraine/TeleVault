package com.televault.ui.vault

import com.televault.crypto.VaultKeyExporter
import com.televault.index.IndexStore
import com.televault.ui.model.AppSettings
import com.televault.ui.settings.SettingsHolder
import com.televault.ui.settings.SettingsViewModel
import com.televault.vault.InMemorySecretStore
import com.televault.vault.Vault
import com.televault.vault.VaultAutoLock
import com.televault.vault.VaultSession
import com.televault.vault.VaultSessionRegistry
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * Regressões do review da Fase 2.5 (Watchtower): A1/A2/M1/M3/B1/B2/B4.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class VaultReview2Test {

    @get:Rule
    val tmp = TemporaryFolder()

    @Before fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        VaultSessionRegistry.lockAndClear()
    }

    @After fun tearDown() {
        VaultSessionRegistry.lockAndClear()
        Dispatchers.resetMain()
    }

    private fun seedVault(password: String = "senha-mestra-forte") {
        val vaultDir = File(tmp.root, "vault").apply { mkdirs() }
        val index = IndexStore(File(vaultDir, "indice.json"))
        index.meta.put("vault", Vault.create(password, n = 1024).vaultMeta)
        index.saveNow()
    }

    private fun TestScope.settle(timeoutMs: Long = 4_000L, condition: () -> Boolean) {
        advanceTimeBy(1_200)
        runCurrent()
        val deadline = System.currentTimeMillis() + timeoutMs
        while (!condition() && System.currentTimeMillis() < deadline) {
            Thread.sleep(10)
            runCurrent()
        }
    }

    // ── A1: biometria a partir de Locked (registry vazio) ───────────────────

    @Test
    fun `A1 biometria desbloqueia partindo de Locked com o registry vazio`() = runTest {
        seedVault()
        val store = InMemorySecretStore()
        val vm = VaultViewModel(filesDirProvider = { tmp.root }, secretStoreProvider = { store })
        // Desbloqueia com senha para "lembrar" a chave (como a tela faz).
        vm.unlock("senha-mestra-forte")
        settle { vm.state.value.status == VaultViewModel.Status.Unlocked }
        assertNotNull("chave lembrada no store", store.load(VaultSession.REMEMBER_ALIAS))

        // Bloqueia: registry.current vira null (estado real Locked).
        vm.lock()
        assertNull(VaultSessionRegistry.current)
        vm.consumeMessage()

        vm.unlockWithBiometric(store)
        settle { vm.state.value.status == VaultViewModel.Status.Unlocked }

        assertEquals(VaultViewModel.Status.Unlocked, vm.state.value.status)
        assertNotNull("sessão recriada do disco", VaultSessionRegistry.current?.masterKeyForTransfer())
        assertNull(vm.state.value.error)
    }

    @Test
    fun `A1 biometria sem chave lembrada pede a senha e nao quebra`() = runTest {
        seedVault()
        val store = InMemorySecretStore()
        val vm = VaultViewModel(filesDirProvider = { tmp.root }, secretStoreProvider = { store })

        vm.unlockWithBiometric(store)

        assertEquals(VaultViewModel.Status.Locked, vm.state.value.status)
        assertTrue(vm.state.value.error.orEmpty().contains("informe a senha"))
    }

    // ── A2/M1: auto-lock global ─────────────────────────────────────────────

    @Test
    fun `A2 auto-lock global trava o cofre quando o tempo dos Ajustes expira`() = runTest {
        seedVault()
        val session = VaultSession(File(tmp.root, "vault"))
        session.unlockOrCreate("senha-mestra-forte")
        VaultSessionRegistry.publish(session)
        session.touch(System.currentTimeMillis() - 10 * 60_000L)

        val locked = VaultAutoLock.check(AppSettings(autoLock = true, autoLockMinutes = 5))

        assertTrue("travou por inatividade", locked)
        assertNull("sessão limpa no lock global", VaultSessionRegistry.current)
        assertFalse(VaultSessionRegistry.unlocked.value)
    }

    @Test
    fun `A2 auto-lock respeita a atividade recente e o desligado`() = runTest {
        seedVault()
        val session = VaultSession(File(tmp.root, "vault"))
        session.unlockOrCreate("senha-mestra-forte")
        VaultSessionRegistry.publish(session)
        session.touch()

        assertFalse(VaultAutoLock.check(AppSettings(autoLock = true, autoLockMinutes = 5)))
        VaultAutoLock.onUserActivity()
        session.touch(System.currentTimeMillis() - 10 * 60_000L)
        assertFalse("auto-lock desligado não trava", VaultAutoLock.check(AppSettings(autoLock = false, autoLockMinutes = 5)))
    }

    @Test
    fun `M1 mudar o tempo nos Ajustes reflete no estado global lido pelo auto-lock`() {
        val vm = SettingsViewModel()
        vm.setAutoLockMinutes(12)
        vm.setAutoLock(false)

        val shared = SettingsHolder.settings.value
        assertEquals("tempo compartilhado com o monitor global", 12, shared.autoLockMinutes)
        assertFalse(shared.autoLock)
    }

    // ── M3/B4: remover cofre em Locked ──────────────────────────────────────

    @Test
    fun `M3 remover cofre apaga arquivos mesmo bloqueado e limpa a chave lembrada`() = runTest {
        seedVault()
        val store = InMemorySecretStore()
        val vm = VaultViewModel(filesDirProvider = { tmp.root }, secretStoreProvider = { store })
        vm.unlock("senha-mestra-forte")
        settle { vm.state.value.status == VaultViewModel.Status.Unlocked }
        assertNotNull(store.load(VaultSession.REMEMBER_ALIAS))

        vm.lock() // current == null, cofre bloqueado
        assertTrue(File(tmp.root, "vault/indice.json").exists())

        vm.removeVault()

        assertEquals(VaultViewModel.Status.NoVault, vm.state.value.status)
        assertFalse("índice apagado mesmo em Locked", File(tmp.root, "vault/indice.json").exists())
        assertNull("B4: segredo lembrado limpo", store.load(VaultSession.REMEMBER_ALIAS))
    }

    @Test
    fun `M3 cofre removido nao reaparece no proximo arranque`() = runTest {
        seedVault()
        val vm = VaultViewModel(filesDirProvider = { tmp.root }, secretStoreProvider = { null })
        vm.removeVault()

        val fresh = VaultViewModel(filesDirProvider = { tmp.root }, secretStoreProvider = { null })
        assertEquals(VaultViewModel.Status.NoVault, fresh.state.value.status)
    }

    // ── B1: canonicalização do vaultMeta exportado ──────────────────────────

    @Test
    fun `B1 vault exportado sai no shape canonico do desktop sem campos extras`() {
        val created = Vault.create("senha-mestra-forte", n = 1024)
        val meta = created.vaultMeta
        meta.put("extraDesconhecido", "x") // campo que faria o desktop rejeitar
        meta.put("masterKey", "nao-pode-sair")

        val raw = VaultKeyExporter.exportPayload(created.masterKey, meta)
        val vault = JSONObject(raw).getJSONObject("vault")

        assertEquals(setOf("v", "salt", "scryptParams", "keyCheck", "updatedAt"), vault.keys().asSequence().toSet())
        assertEquals(setOf("N", "r", "p"), vault.getJSONObject("scryptParams").keys().asSequence().toSet())
        assertEquals(setOf("v", "iv", "tag", "ct"), vault.getJSONObject("keyCheck").keys().asSequence().toSet())
        assertFalse("masterKey nunca sai", vault.has("masterKey"))
        assertFalse("campo extra removido", vault.has("extraDesconhecido"))
    }

    // ── B2: importar chave sobre cofre com arquivos ─────────────────────────

    @Test
    fun `B2 importar chave em cofre com arquivos e recusado sem alterar o indice`() = runTest {
        val source = VaultSession(File(tmp.root, "origem").apply { mkdirs() })
        source.index.meta.put("vault", Vault.create("senha-mestra-forte", n = 1024).vaultMeta)
        source.index.saveNow()
        source.unlockOrCreate("senha-mestra-forte")
        val exported = source.exportKeyPayload()

        val dest = VaultSession(File(tmp.root, "destino").apply { mkdirs() })
        dest.index.meta.put("vault", Vault.create("outra-senha-forte", n = 1024).vaultMeta)
        dest.index.saveNow()
        dest.unlockOrCreate("outra-senha-forte")
        dest.addTestFile() // cofre com arquivo de outra chave
        val before = File(tmp.root, "destino/indice.json").readText()

        var message: String? = null
        try {
            dest.importKeyPayload(exported)
        } catch (e: IllegalStateException) {
            message = e.message
        }

        assertTrue(message.orEmpty().contains("não está vazio"))
        assertEquals("índice intacto após recusa", before, File(tmp.root, "destino/indice.json").readText())
        assertNotEquals(0, dest.index.stats().files)
    }

    // ── DIVERGE-1/2 do Sentinel (E2E Fase 2) ────────────────────────────────

    @Test
    fun `DIVERGE1 falha ao lembrar a chave nao e engolida silenciosamente`() = runTest {
        seedVault()
        val failing = object : com.televault.vault.SecretStore {
            override fun save(alias: String, value: ByteArray) = throw IllegalStateException("keystore negou o encrypt")
            override fun load(alias: String): ByteArray? = null
            override fun clear(alias: String) = Unit
        }
        val vm = VaultViewModel(filesDirProvider = { tmp.root }, secretStoreProvider = { failing })

        vm.unlock("senha-mestra-forte")
        settle { vm.state.value.status == VaultViewModel.Status.Unlocked }

        assertEquals(VaultViewModel.Status.Unlocked, vm.state.value.status)
        assertTrue(
            "falha do segredo é avisada ao usuário",
            vm.state.value.error.orEmpty().contains("biometria"),
        )
    }

    @Test
    fun `DIVERGE1 segredo lembrado no unlock por senha habilita a biometria em Locked`() = runTest {
        seedVault()
        val store = InMemorySecretStore()
        val vm = VaultViewModel(filesDirProvider = { tmp.root }, secretStoreProvider = { store })

        vm.unlock("senha-mestra-forte")
        settle { vm.state.value.status == VaultViewModel.Status.Unlocked }
        assertNotNull("segredo gravado no unlock por senha", store.load(VaultSession.REMEMBER_ALIAS))
        assertNull("sem erro no caminho feliz", vm.state.value.error)

        vm.lock()
        vm.consumeMessage()
        vm.unlockWithBiometric(store)
        settle { vm.state.value.status == VaultViewModel.Status.Unlocked }

        assertEquals("biometria desbloqueia em Locked", VaultViewModel.Status.Unlocked, vm.state.value.status)
    }

    @Test
    fun `DIVERGE2 arquivo ilegivel do seletor avisa em vez de silencio`() {
        val vm = VaultViewModel(filesDirProvider = { tmp.root }, secretStoreProvider = { null })
        vm.importFailed("Não foi possível ler o arquivo selecionado")
        assertEquals("Não foi possível ler o arquivo selecionado", vm.state.value.error)

        vm.consumeMessage()
        vm.importKey("") // sem conteúdo continua explicando o que fazer
        assertTrue(vm.state.value.error.orEmpty().contains("Selecione um arquivo TVKEY1"))
    }
}
