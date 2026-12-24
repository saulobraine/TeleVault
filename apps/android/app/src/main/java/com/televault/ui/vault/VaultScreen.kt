package com.televault.ui.vault

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.DeleteForever
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.Fingerprint
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.LockOpen
import androidx.compose.material.icons.filled.Upload
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material.icons.filled.VisibilityOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.televault.ui.components.ButtonVariant
import com.televault.ui.components.StatusChip
import com.televault.ui.components.SubCard
import com.televault.ui.components.TeleVaultButton
import com.televault.ui.components.TeleVaultDivider
import com.televault.ui.components.TeleVaultTextField
import com.televault.ui.components.TeleVaultTopBar
import com.televault.ui.components.ToggleRow
import com.televault.ui.components.Tone
import com.televault.ui.theme.TeleVaultColors
import com.televault.ui.theme.TeleVaultShapes
import com.televault.ui.theme.TeleVaultSpacing
import com.televault.ui.theme.TeleVaultTypography

/**
 * 02 — VaultScreen. Spec: 02-VaultScreen Spec.
 * Criar / desbloquear / bloquear cofre, export/import TVKEY1 e biometria.
 */
@Composable
fun VaultScreen(
    onUnlocked: () -> Unit,
    onNavigate: (String) -> Unit,
    onBackToLogin: () -> Unit = {},
    viewModel: VaultViewModel = viewModel(),
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val context = androidx.compose.ui.platform.LocalContext.current
    val snackbar = remember { SnackbarHostState() }
    var showRemoveDialog by rememberSaveable { mutableStateOf(false) }
    var showChangePassword by rememberSaveable { mutableStateOf(false) }

    // DIVERGE-2 (Sentinel): o botão Importar precisa de um seletor de arquivo
    // real (SAF/GetContent) — antes chamava importKey() sem argumento e caía
    // sempre em "Selecione um arquivo TVKEY1".
    val importLauncher = androidx.activity.compose.rememberLauncherForActivityResult(
        contract = androidx.activity.result.contract.ActivityResultContracts.GetContent(),
    ) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        val text = runCatching {
            context.contentResolver.openInputStream(uri)?.bufferedReader()?.use { it.readText() }
        }.getOrNull()
        if (text.isNullOrBlank()) viewModel.importFailed("Não foi possível ler o arquivo selecionado")
        else viewModel.importKey(text)
    }

    LaunchedEffect(state.successMessage, state.error) {
        val msg = state.successMessage ?: state.error
        if (msg != null) {
            snackbar.showSnackbar(msg)
            viewModel.consumeMessage()
        }
    }

    // Fase 2.5 (A2): o monitor de auto-lock vive na Activity (global), não
    // nesta tela — o cofre também trava em Drive/Transfers/Ajustes.

    Scaffold(
        containerColor = TeleVaultColors.Background,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            TeleVaultTopBar(
                title = "Cofre",
                subtitle = when (state.status) {
                    VaultViewModel.Status.NoVault -> "Nenhum cofre configurado"
                    VaultViewModel.Status.Locked -> "Bloqueado"
                    VaultViewModel.Status.Unlocked -> "Desbloqueado"
                },
                onBack = onBackToLogin,
            )
        },
    ) { padding ->
        Column(
            modifier = Modifier

                .fillMaxSize()
                .padding(padding)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = TeleVaultSpacing.ScreenPadding, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(24.dp),
        ) {
            StatusCard(state)

            when (state.status) {
                VaultViewModel.Status.NoVault -> CreateVaultCard(viewModel, state)
                VaultViewModel.Status.Locked -> UnlockCard(viewModel, state)
                VaultViewModel.Status.Unlocked -> UnlockedActions(
                    state = state,
                    onCreate = {},
                    onNavigate = onNavigate,
                    onLock = viewModel::lock,
                    onChangePassword = { showChangePassword = true },
                    onExport = viewModel::exportKey,
                    onImport = { importLauncher.launch("*/*") },
                    onBiometric = viewModel::setBiometric,
                    onRemove = { showRemoveDialog = true },
                )
            }

            Spacer(Modifier.height(24.dp))
        }
    }

    if (showRemoveDialog) {
        RemoveVaultDialog(
            onDismiss = { showRemoveDialog = false },
            onConfirm = {
                showRemoveDialog = false
                viewModel.removeVault()
            },
        )
    }

    if (showChangePassword) {
        ChangePasswordDialog(
            onDismiss = { showChangePassword = false },
            onConfirm = { current, newPassword, confirm ->
                showChangePassword = false
                viewModel.changePassword(current, newPassword, confirm)
            },
        )
    }
}

@Composable
private fun StatusCard(state: VaultViewModel.State) {
    val unlocked = state.status == VaultViewModel.Status.Unlocked
    val noVault = state.status == VaultViewModel.Status.NoVault
    SubCard(padding = 24.dp, containerColor = TeleVaultColors.Surface) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Ícone de status 64dp sem tile (deltas §3: stroke 1.8, mint quando desbloqueado).
            Icon(
                imageVector = when {
                    noVault -> Icons.Default.Lock
                    unlocked -> Icons.Default.LockOpen
                    else -> Icons.Default.Lock
                },
                contentDescription = null,
                tint = when {
                    noVault -> TeleVaultColors.AccentCyan
                    unlocked -> TeleVaultColors.Success
                    else -> TeleVaultColors.Error
                },
                modifier = Modifier.size(64.dp),
            )
            Text(
                text = when {
                    noVault -> "Criar cofre"
                    unlocked -> "Cofre desbloqueado"
                    else -> "Cofre bloqueado"
                },
                style = TeleVaultTypography.HeadlineSmall,
            )
            Text(
                text = when {
                    noVault -> "Defina uma senha mestra para começar. Ela nunca sai do dispositivo."
                    unlocked -> "Seus arquivos estão acessíveis nesta sessão."
                    else -> "Seus arquivos estão protegidos. Desbloqueie para acessar."
                },
                style = TeleVaultTypography.BodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Center,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                when {
                    noVault -> StatusChip("Sem cofre", Tone.Neutral)
                    unlocked -> {
                        StatusChip("Desbloqueado", Tone.Success)
                        if (state.biometricEnabled) StatusChip("Biometria ativa", Tone.Primary, icon = Icons.Default.Fingerprint)
                    }
                    else -> StatusChip("Bloqueado", Tone.Error)
                }
            }
            if (state.busy) {
                Text("Processando...", style = TeleVaultTypography.LabelMedium, color = MaterialTheme.colorScheme.primary)
            }
        }
    }
}

@Composable
private fun CreateVaultCard(viewModel: VaultViewModel, state: VaultViewModel.State) {
    var password by rememberSaveable { mutableStateOf("") }
    var confirm by rememberSaveable { mutableStateOf("") }
    var visible by rememberSaveable { mutableStateOf(false) }
    val strength = passwordStrength(password)

    SubCard {
        Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Text("Proteger seu cofre", style = TeleVaultTypography.TitleMedium)
            TeleVaultTextField(
                value = password,
                onValueChange = { password = it },
                label = "Nova senha",
                placeholder = "Mínimo 8 caracteres",
                visualTransformation = if (visible) VisualTransformation.None else PasswordVisualTransformation(),
                trailingIcon = {
                    IconButton(onClick = { visible = !visible }) {
                        Icon(if (visible) Icons.Default.VisibilityOff else Icons.Default.Visibility, contentDescription = "Mostrar/ocultar")
                    }
                },
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Next),
            )
            StrengthBar(strength)
            TeleVaultTextField(
                value = confirm,
                onValueChange = { confirm = it },
                label = "Confirmar senha",
                isError = confirm.isNotEmpty() && confirm != password,
                errorText = if (confirm.isNotEmpty() && confirm != password) "As senhas não conferem" else null,
                visualTransformation = PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
            )
            TeleVaultButton(
                text = "Criar cofre",
                onClick = { viewModel.createVault(password, confirm) },
                fullWidth = true,
                size = com.televault.ui.components.ButtonSize.Large,
                loading = state.busy,
                enabled = password.length >= 8 && confirm == password,
            )
        }
    }
}

@Composable
private fun UnlockCard(viewModel: VaultViewModel, state: VaultViewModel.State) {
    val context = androidx.compose.ui.platform.LocalContext.current
    var password by rememberSaveable { mutableStateOf("") }
    var visible by rememberSaveable { mutableStateOf(false) }

    SubCard {
        Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Text("Desbloquear", style = TeleVaultTypography.TitleMedium)
            TeleVaultTextField(
                value = password,
                onValueChange = { password = it },
                label = "Senha mestra",
                placeholder = "••••••••",
                leadingIcon = Icons.Default.Lock,
                visualTransformation = if (visible) VisualTransformation.None else PasswordVisualTransformation(),
                trailingIcon = {
                    IconButton(onClick = { visible = !visible }) {
                        Icon(if (visible) Icons.Default.VisibilityOff else Icons.Default.Visibility, contentDescription = "Mostrar/ocultar")
                    }
                },
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
                isError = state.error != null,
                errorText = state.error,
            )
            TeleVaultButton(
                text = "Desbloquear",
                onClick = { viewModel.unlock(password) },
                fullWidth = true,
                size = com.televault.ui.components.ButtonSize.Large,
                loading = state.busy,
                enabled = password.isNotBlank(),
            )
            if (state.biometricEnabled) {
                TeleVaultButton(
                    text = "Usar biometria",
                    onClick = {
                        // Sentinel/A1: sem biometria cadastrada, avisa em vez de no-op.
                        val manager = androidx.biometric.BiometricManager.from(context)
                        val can = manager.canAuthenticate(androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_STRONG)
                        if (can != androidx.biometric.BiometricManager.BIOMETRIC_SUCCESS) {
                            viewModel.importFailed("Biometria não cadastrada neste aparelho — use a senha")
                        } else {
                            requestBiometric(context) { viewModel.unlockWithBiometric(keystoreSecretStore(context)) }
                        }
                    },
                    variant = ButtonVariant.Outline,
                    fullWidth = true,
                    leadingIcon = Icons.Default.Fingerprint,
                )
            }
        }
    }
}

@Composable
private fun UnlockedActions(
    state: VaultViewModel.State,
    onCreate: () -> Unit,
    onNavigate: (String) -> Unit,
    onLock: () -> Unit,
    onChangePassword: () -> Unit,
    onExport: () -> Unit,
    onImport: () -> Unit,
    onBiometric: (Boolean) -> Unit,
    onRemove: () -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        SubCard {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text("Sessão", style = TeleVaultTypography.TitleMedium)
                TeleVaultButton(
                    text = "Abrir o Drive",
                    onClick = { onNavigate("drive") },
                    fullWidth = true,
                    leadingIcon = Icons.Default.LockOpen,
                )
                TeleVaultButton(
                    text = "Bloquear cofre",
                    onClick = onLock,
                    variant = ButtonVariant.Outline,
                    fullWidth = true,
                    leadingIcon = Icons.Default.Lock,
                )
                TeleVaultButton(
                    text = "Trocar senha",
                    onClick = onChangePassword,
                    variant = ButtonVariant.Outline,
                    fullWidth = true,
                    leadingIcon = Icons.Default.Lock,
                )
                TeleVaultButton(
                    text = "Ver logs",
                    onClick = { onNavigate("logs") },
                    variant = ButtonVariant.Ghost,
                    fullWidth = true,
                )
            }
        }

        SubCard {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text("Chave mestra (TVKEY1)", style = TeleVaultTypography.TitleMedium)
                Text(
                    "Exporte a chave embrulhada para restaurar o cofre em outro dispositivo.",
                    style = TeleVaultTypography.BodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    TeleVaultButton(
                        text = "Exportar",
                        onClick = onExport,
                        variant = ButtonVariant.Outline,
                        leadingIcon = Icons.Default.Download,
                        modifier = Modifier.weight(1f),
                    )
                    TeleVaultButton(
                        text = "Importar",
                        onClick = onImport,
                        variant = ButtonVariant.Outline,
                        leadingIcon = Icons.Default.Upload,
                        modifier = Modifier.weight(1f),
                    )
                }
                TeleVaultDivider()
                ToggleRow(
                    title = "Desbloqueio por biometria",
                    subtitle = "Use digital/face para desbloquear rápido",
                    checked = state.biometricEnabled,
                    onCheckedChange = onBiometric,
                )
            }
        }

        SubCard(containerColor = TeleVaultColors.Error.copy(alpha = 0.08f)) {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                // Seção caps mono 10sp/600 ciano (deltas §3).
                Text("ZONA DE RISCO", style = TeleVaultTypography.SectionTitle, color = MaterialTheme.colorScheme.primary)
                // Gatilho destrutivo outlined danger (bg #1C2027, texto #FFB4AB).
                TeleVaultButton(
                    text = "Remover cofre",
                    onClick = onRemove,
                    variant = ButtonVariant.OutlineDanger,
                    fullWidth = true,
                    leadingIcon = Icons.Default.DeleteForever,
                )
            }
        }
    }
}

@Composable
private fun StrengthBar(strength: Float) {
    val color = when {
        strength < 0.4f -> TeleVaultColors.Error
        strength < 0.75f -> TeleVaultColors.Warning
        else -> TeleVaultColors.Success
    }
    androidx.compose.material3.LinearProgressIndicator(
        progress = { strength },
        modifier = Modifier.fillMaxWidth().height(4.dp).clip(TeleVaultShapes.Full),
        color = color,
        trackColor = MaterialTheme.colorScheme.surfaceContainerHighest,
    )
}

private fun passwordStrength(password: String): Float {
    if (password.isEmpty()) return 0f
    var score = 0
    if (password.length >= 8) score++
    if (password.length >= 12) score++
    if (password.any { it.isDigit() }) score++
    if (password.any { it.isUpperCase() }) score++
    if (password.any { !it.isLetterOrDigit() }) score++
    return (score / 5f).coerceIn(0f, 1f)
}

@Composable
private fun RemoveVaultDialog(onDismiss: () -> Unit, onConfirm: () -> Unit) {
    var confirmText by remember { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Remover cofre?") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(
                    "Isso apaga TODOS os dados locais e o índice. Chaves exportadas continuam válidas.",
                    style = TeleVaultTypography.BodyMedium,
                )
                TeleVaultTextField(
                    value = confirmText,
                    onValueChange = { confirmText = it },
                    label = "Digite REMOVER para confirmar",
                    isError = confirmText.isNotEmpty() && !canConfirmVaultRemoval(confirmText),
                )
            }
        },
        confirmButton = {
            // Destrutivo preenchido: #93000A + texto #FFB4AB 13sp/600, 48dp, radius 8dp.
            androidx.compose.material3.Button(
                onClick = onConfirm,
                enabled = canConfirmVaultRemoval(confirmText),
                shape = TeleVaultShapes.Medium,
                modifier = Modifier.height(48.dp),
                contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 16.dp),
                colors = androidx.compose.material3.ButtonDefaults.buttonColors(
                    containerColor = TeleVaultColors.ErrorContainer,
                    contentColor = TeleVaultColors.OnErrorContainer,
                    disabledContainerColor = TeleVaultColors.ErrorContainer.copy(alpha = 0.35f),
                    disabledContentColor = TeleVaultColors.OnErrorContainer.copy(alpha = 0.6f),
                ),
            ) {
                Text("Remover", style = TeleVaultTypography.LabelLarge)
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text("Cancelar", style = TeleVaultTypography.LabelMedium, color = MaterialTheme.colorScheme.primary)
            }
        },
        containerColor = TeleVaultColors.Surface,
        shape = TeleVaultShapes.Medium,
    )
}

@Composable
private fun ChangePasswordDialog(
    onDismiss: () -> Unit,
    onConfirm: (current: String, newPassword: String, confirm: String) -> Unit,
) {
    var current by rememberSaveable { mutableStateOf("") }
    var newPassword by rememberSaveable { mutableStateOf("") }
    var confirm by rememberSaveable { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Trocar senha mestra") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                TeleVaultTextField(
                    value = current,
                    onValueChange = { current = it },
                    label = "Senha atual",
                    placeholder = "••••••••",
                    leadingIcon = Icons.Default.Lock,
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Next),
                )
                TeleVaultTextField(
                    value = newPassword,
                    onValueChange = { newPassword = it },
                    label = "Nova senha",
                    placeholder = "Mínimo 8 caracteres",
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Next),
                )
                StrengthBar(passwordStrength(newPassword))
                TeleVaultTextField(
                    value = confirm,
                    onValueChange = { confirm = it },
                    label = "Confirmar nova senha",
                    isError = confirm.isNotEmpty() && confirm != newPassword,
                    errorText = if (confirm.isNotEmpty() && confirm != newPassword) "As senhas não conferem" else null,
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
                )
            }
        },
        confirmButton = {
            TextButton(
                onClick = { onConfirm(current, newPassword, confirm) },
                enabled = current.length >= 4 && newPassword.length >= 8 && confirm == newPassword,
            ) { Text("Salvar") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancelar") } },
        containerColor = TeleVaultColors.Surface,
        shape = TeleVaultShapes.Medium,
    )
}

/**
 * Fase 2.5: o BiometricPrompt é o gate LOCAL de conveniência — em caso de
 * sucesso, a chave lembrada no Android Keystore (2.7) desbloqueia o cofre;
 * nunca substitui a senha (sem chave lembrada, o fluxo pede a senha).
 */
private fun requestBiometric(
    context: android.content.Context,
    onSuccess: () -> Unit,
) {
    val activity = context as? androidx.fragment.app.FragmentActivity ?: return
    val prompt = androidx.biometric.BiometricPrompt(
        activity,
        androidx.core.content.ContextCompat.getMainExecutor(activity),
        object : androidx.biometric.BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: androidx.biometric.BiometricPrompt.AuthenticationResult) {
                onSuccess()
            }
        },
    )
    val info = androidx.biometric.BiometricPrompt.PromptInfo.Builder()
        .setTitle("Desbloquear o cofre")
        .setSubtitle("Use a biometria para acessar a chave lembrada")
        .setNegativeButtonText("Usar senha")
        .build()
    prompt.authenticate(info)
}

/** Fase 2.7: segredo lembrado vive cifrado pelo Android Keystore (nunca em claro). */
private fun keystoreSecretStore(context: android.content.Context): com.televault.vault.SecretStore =
    com.televault.vault.AndroidKeystoreSecretStore(java.io.File(context.filesDir, "keystore"))
