package com.televault.ui.login

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.CloudQueue
import androidx.compose.material.icons.filled.ErrorOutline
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.Phone
import androidx.compose.material.icons.filled.QrCode2
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material.icons.filled.VisibilityOff
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.televault.ui.components.ButtonVariant
import com.televault.ui.components.SubCard
import com.televault.ui.components.TeleVaultButton
import com.televault.ui.components.TeleVaultTextField
import com.televault.ui.components.Tone
import com.televault.ui.components.TeleVaultBadge
import com.televault.ui.theme.TeleVaultColors
import com.televault.ui.theme.TeleVaultShapes
import com.televault.ui.theme.TeleVaultSpacing
import com.televault.ui.theme.TeleVaultTypography
import kotlinx.coroutines.delay

/**
 * 01 — LoginScreen. Spec: 01-LoginScreen Spec.
 * Telefone → código → 2FA, QR inline e modo demonstração para o protótipo.
 */
@Composable
fun LoginScreen(
    onLoginSuccess: () -> Unit,
    viewModel: LoginViewModel = viewModel(),
) {
    val state by viewModel.uiState.collectAsStateWithLifecycle()
    var phone by rememberSaveable { mutableStateOf("") }
    var code by rememberSaveable { mutableStateOf("") }
    var password2fa by rememberSaveable { mutableStateOf("") }
    var qrExpanded by rememberSaveable { mutableStateOf(false) }

    LaunchedEffect(state) {
        if (state is LoginViewModel.UiState.Success) {
            delay(650)
            onLoginSuccess()
        }
    }

    Surface(modifier = Modifier.fillMaxSize(), color = TeleVaultColors.Background) {
        BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
            val screenWidth = maxWidth
            val expanded = screenWidth >= 840.dp
            if (expanded) {
                Row(modifier = Modifier.fillMaxSize()) {
                    BrandPanel(modifier = Modifier.weight(1f).fillMaxHeight())
                    Box(
                        modifier = Modifier.weight(1f).fillMaxHeight(),
                        contentAlignment = Alignment.Center,
                    ) {
                        LoginCard(
                            modifier = Modifier.width(440.dp),
                            state = state,
                            phone = phone,
                            onPhoneChange = { phone = it },
                            code = code,
                            onCodeChange = { code = it },
                            password2fa = password2fa,
                            onPassword2faChange = { password2fa = it },
                            qrExpanded = qrExpanded,
                            onToggleQr = { qrExpanded = !qrExpanded },
                            viewModel = viewModel,
                            onLoginSuccess = onLoginSuccess,
                        )
                    }
                }
            } else {
                Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    LoginCard(
                        modifier = Modifier
                            .fillMaxWidth()
                            .then(if (screenWidth >= 600.dp) Modifier.width(400.dp) else Modifier),
                        state = state,
                        phone = phone,
                        onPhoneChange = { phone = it },
                        code = code,
                        onCodeChange = { code = it },
                        password2fa = password2fa,
                        onPassword2faChange = { password2fa = it },
                        qrExpanded = qrExpanded,
                        onToggleQr = { qrExpanded = !qrExpanded },
                        viewModel = viewModel,
                        onLoginSuccess = onLoginSuccess,
                    )
                }
            }
        }
    }
}

@Composable
private fun BrandPanel(modifier: Modifier = Modifier) {
    Box(
        modifier = modifier
            .background(
                androidx.compose.ui.graphics.Brush.verticalGradient(
                    listOf(TeleVaultColors.Tonal1, TeleVaultColors.Background),
                ),
            )
            .padding(48.dp),
        contentAlignment = Alignment.CenterStart,
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(20.dp)) {
            Box(
                modifier = Modifier
                    .size(96.dp)
                    .clip(TeleVaultShapes.Large)
                    .background(TeleVaultColors.AccentCyan.copy(alpha = 0.12f))
                    .border(1.dp, TeleVaultColors.AccentCyan.copy(alpha = 0.4f), TeleVaultShapes.Large),
                contentAlignment = Alignment.Center,
            ) {
                Icon(Icons.Default.CloudQueue, contentDescription = null, tint = TeleVaultColors.AccentCyan, modifier = Modifier.size(44.dp))
            }
            Text("TeleVault", style = TeleVaultTypography.DisplaySmall, color = TeleVaultColors.OnBackground)
            Text(
                "Seu armazenamento privado, cifrado de ponta a ponta e hospedado no Telegram.",
                style = TeleVaultTypography.BodyLarge,
                color = TeleVaultColors.OnBackgroundSecondary,
                modifier = Modifier.width(360.dp),
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TeleVaultBadge("Zero-knowledge", Tone.Success)
                TeleVaultBadge("TDLib", Tone.Primary)
                TeleVaultBadge("Open Source", Tone.Neutral)
            }
        }
    }
}

@Composable
private fun LoginCard(
    modifier: Modifier,
    state: LoginViewModel.UiState,
    phone: String,
    onPhoneChange: (String) -> Unit,
    code: String,
    onCodeChange: (String) -> Unit,
    password2fa: String,
    onPassword2faChange: (String) -> Unit,
    qrExpanded: Boolean,
    onToggleQr: () -> Unit,
    viewModel: LoginViewModel,
    onLoginSuccess: () -> Unit,
) {
    val context = LocalContext.current
    val keyboard = LocalSoftwareKeyboardController.current
    val scroll = rememberScrollState()

    Column(
        modifier = modifier
            .verticalScroll(scroll)
            .imePadding()
            .padding(horizontal = 24.dp, vertical = 32.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(20.dp),
    ) {
        // Logo compacto
        Box(
            modifier = Modifier
                .size(72.dp)
                .clip(TeleVaultShapes.Large)
                .background(TeleVaultColors.AccentCyan.copy(alpha = 0.12f))
                .border(1.dp, TeleVaultColors.AccentCyan.copy(alpha = 0.35f), TeleVaultShapes.Large),
            contentAlignment = Alignment.Center,
        ) {
            Icon(Icons.Default.CloudQueue, contentDescription = "TeleVault", tint = TeleVaultColors.AccentCyan, modifier = Modifier.size(34.dp))
        }
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Text("TeleVault", style = TeleVaultTypography.HeadlineMedium, color = TeleVaultColors.OnBackground)
            Text(
                "Seu armazenamento privado",
                style = TeleVaultTypography.BodyMedium,
                color = TeleVaultColors.OnBackgroundSecondary,
            )
        }

        SubCard(containerColor = TeleVaultColors.Surface) {
            Column(
                modifier = Modifier.animateContentSize(),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                when (state) {
                    is LoginViewModel.UiState.Idle,
                    is LoginViewModel.UiState.SendingCode -> {
                        Text("Entrar no Telegram", style = TeleVaultTypography.TitleMedium)
                        Text(
                            "Enviaremos um código por SMS ou pelo app.",
                            style = TeleVaultTypography.BodySmall,
                            color = TeleVaultColors.OnBackgroundSecondary,
                        )
                        TeleVaultTextField(
                            value = phone,
                            onValueChange = onPhoneChange,
                            label = "Telefone",
                            placeholder = "+55 (11) 99999-9999",
                            leadingIcon = Icons.Default.Phone,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Phone, imeAction = ImeAction.Done),
                        )
                        TeleVaultButton(
                            text = if (state is LoginViewModel.UiState.SendingCode) "Enviando..." else "Enviar código",
                            onClick = { keyboard?.hide(); viewModel.sendCode(phone) },
                            fullWidth = true,
                            size = com.televault.ui.components.ButtonSize.Large,
                            loading = state is LoginViewModel.UiState.SendingCode,
                            enabled = phone.filter { it.isDigit() }.length >= 10,
                        )
                        OrDivider()
                        TeleVaultButton(
                            text = if (qrExpanded) "Ocultar QR Code" else "Entrar via QR Code",
                            onClick = onToggleQr,
                            variant = ButtonVariant.Outline,
                            fullWidth = true,
                            leadingIcon = Icons.Default.QrCode2,
                        )
                        AnimatedVisibility(visible = qrExpanded) {
                            QrPanel()
                        }
                    }

                    is LoginViewModel.UiState.CodeSent -> {
                        Text("Código de verificação", style = TeleVaultTypography.TitleMedium)
                        Text(
                            "Enviamos um código para ${viewModel.pendingPhone ?: phone}",
                            style = TeleVaultTypography.BodySmall,
                            color = TeleVaultColors.OnBackgroundSecondary,
                        )
                        TeleVaultTextField(
                            value = code,
                            onValueChange = { if (it.length <= 6) onCodeChange(it.filter(Char::isDigit)) },
                            label = "Código",
                            placeholder = "12345",
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword, imeAction = ImeAction.Done),
                            helperText = "No protótipo, qualquer código de 5 dígitos funciona",
                        )
                        TeleVaultButton(
                            text = "Verificar",
                            onClick = { keyboard?.hide(); viewModel.verifyCode(code) },
                            fullWidth = true,
                            size = com.televault.ui.components.ButtonSize.Large,
                            enabled = code.length >= 5,
                        )
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            TextButton(onClick = { viewModel.backToPhone(); onCodeChange("") }) {
                                Text("Trocar número", style = TeleVaultTypography.LabelMedium)
                            }
                            TextButton(onClick = viewModel::resendCode) {
                                Text("Reenviar", style = TeleVaultTypography.LabelMedium)
                            }
                        }
                    }

                    is LoginViewModel.UiState.SigningIn,
                    is LoginViewModel.UiState.CheckingPassword -> {
                        Column(
                            modifier = Modifier.fillMaxWidth().padding(vertical = 16.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(16.dp),
                        ) {
                            CircularProgressIndicator(color = TeleVaultColors.AccentCyan)
                            Text(
                                if (state is LoginViewModel.UiState.SigningIn) "Verificando código..." else "Verificando senha 2FA...",
                                style = TeleVaultTypography.BodyMedium,
                                color = TeleVaultColors.OnBackgroundSecondary,
                            )
                        }
                    }

                    is LoginViewModel.UiState.NeedPassword -> {
                        Text("Autenticação de dois fatores", style = TeleVaultTypography.TitleMedium)
                        Text(
                            "Digite sua senha 2FA do Telegram.",
                            style = TeleVaultTypography.BodySmall,
                            color = TeleVaultColors.OnBackgroundSecondary,
                        )
                        var visible by rememberSaveable { mutableStateOf(false) }
                        TeleVaultTextField(
                            value = password2fa,
                            onValueChange = onPassword2faChange,
                            label = "Senha 2FA",
                            placeholder = "••••••••",
                            leadingIcon = Icons.Default.Lock,
                            visualTransformation = if (visible) VisualTransformation.None else PasswordVisualTransformation(),
                            trailingIcon = {
                                IconButton(onClick = { visible = !visible }) {
                                    Icon(
                                        if (visible) Icons.Default.VisibilityOff else Icons.Default.Visibility,
                                        contentDescription = if (visible) "Ocultar senha" else "Mostrar senha",
                                    )
                                }
                            },
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
                        )
                        TeleVaultButton(
                            text = "Confirmar",
                            onClick = { keyboard?.hide(); viewModel.checkPassword(password2fa) },
                            fullWidth = true,
                            size = com.televault.ui.components.ButtonSize.Large,
                            enabled = password2fa.isNotBlank(),
                        )
                    }

                    is LoginViewModel.UiState.Success -> {
                        Column(
                            modifier = Modifier.fillMaxWidth().padding(vertical = 12.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Icon(Icons.Default.CheckCircle, contentDescription = null, tint = TeleVaultColors.Success, modifier = Modifier.size(48.dp))
                            Text("Conectado!", style = TeleVaultTypography.HeadlineSmall, color = TeleVaultColors.Success)
                            val name = state.user?.displayName ?: "Conta de demonstração"
                            Text(name, style = TeleVaultTypography.BodyMedium, color = TeleVaultColors.OnBackgroundSecondary)
                            Text(
                                "Redirecionando para o cofre...",
                                style = TeleVaultTypography.BodySmall,
                                color = TeleVaultColors.OnBackgroundTertiary,
                            )
                        }
                    }

                    is LoginViewModel.UiState.Error -> {
                        Column(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Icon(Icons.Default.ErrorOutline, contentDescription = null, tint = TeleVaultColors.Error, modifier = Modifier.size(40.dp))
                            Text("Não foi possível entrar", style = TeleVaultTypography.TitleMedium, color = TeleVaultColors.Error)
                            Text(
                                state.message,
                                style = TeleVaultTypography.BodySmall,
                                color = TeleVaultColors.OnBackgroundSecondary,
                                textAlign = TextAlign.Center,
                            )
                            TeleVaultButton(
                                text = "Tentar novamente",
                                onClick = { viewModel.cancel(); onCodeChange(""); onPassword2faChange("") },
                                fullWidth = true,
                            )
                        }
                    }
                }
            }
        }

        if (state is LoginViewModel.UiState.Idle || state is LoginViewModel.UiState.SendingCode) {
            TextButton(onClick = { viewModel.demoLogin() }) {
                Text("Entrar no modo demonstração", style = TeleVaultTypography.LabelMedium, color = TeleVaultColors.AccentCyan)
            }
        }

        Text(
            "Zero-knowledge • Chaves só em memória • Open Source",
            style = TeleVaultTypography.LabelSmall,
            color = TeleVaultColors.OnBackgroundTertiary,
            textAlign = TextAlign.Center,
        )
    }
}

@Composable
private fun QrPanel() {
    Column(
        modifier = Modifier.fillMaxWidth(),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        QrPlaceholder()
        Text(
            "Telegram → Configurações → Dispositivos → Conectar dispositivo",
            style = TeleVaultTypography.BodySmall,
            color = TeleVaultColors.OnBackgroundSecondary,
            textAlign = TextAlign.Center,
        )
    }
}

@Composable
private fun QrPlaceholder() {
    Box(
        modifier = Modifier
            .size(240.dp)
            .clip(TeleVaultShapes.Medium)
            .background(TeleVaultColors.OnBackground)
            .border(1.dp, TeleVaultColors.Outline, TeleVaultShapes.Medium)
            .padding(16.dp),
    ) {
        // Padrão pseudo-QR determinístico (protótipo, sem rede).
        Column(
            modifier = Modifier.fillMaxSize(),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            repeat(21) { row ->
                Row(
                    modifier = Modifier.fillMaxWidth().weight(1f),
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    repeat(21) { col ->
                        val on = ((row * 7 + col * 13 + row * col) % 5) < 2
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .fillMaxHeight()
                                .background(if (on) TeleVaultColors.Background else androidx.compose.ui.graphics.Color.Transparent),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun OrDivider() {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        androidx.compose.material3.HorizontalDivider(modifier = Modifier.weight(1f), color = TeleVaultColors.OutlineVariant)
        Text("ou", style = TeleVaultTypography.LabelSmall, color = TeleVaultColors.OnBackgroundTertiary)
        androidx.compose.material3.HorizontalDivider(modifier = Modifier.weight(1f), color = TeleVaultColors.OutlineVariant)
    }
}
