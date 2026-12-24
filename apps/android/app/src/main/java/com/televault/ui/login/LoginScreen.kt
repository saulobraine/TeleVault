package com.televault.ui.login

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.layout.heightIn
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
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.Phone
import androidx.compose.material.icons.filled.QrCode2
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material.icons.filled.VisibilityOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.televault.ui.components.ButtonVariant
import com.televault.ui.components.SubCard
import com.televault.ui.components.TeleVaultButton
import com.televault.ui.components.TeleVaultTextField
import com.televault.ui.components.Tone
import com.televault.telegram.TelegramPortFactory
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
    val context = LocalContext.current
    val realViewModel: LoginViewModel = viewModel(
        key = "login-real",
        factory = LoginViewModel.factory(
            portProvider = { TelegramPortFactory.create(context) },
        ),
    )
    val loginViewModel = if (realViewModel.effectivePort != null) realViewModel else viewModel
    val state by loginViewModel.uiState.collectAsStateWithLifecycle()
    // Sessão persistida do TDLib: se o cliente já está autorizado (restart),
    // entra direto no cofre. No modo demo (porta nula) é no-op.
    LaunchedEffect(loginViewModel) { loginViewModel.restoreSessionIfAuthorized() }
    // M1 (gate Fase 1): credenciais de login nunca em rememberSaveable — o
    // saved-instance-state vai para o Bundle e e gravado em disco em process
    // death, persistindo a senha 2FA em texto claro. `remember` morre com o
    // processo e o usuario redigita (o TDLib so pede 2FA de novo apos login).
    var phone by remember { mutableStateOf("") }
    var code by remember { mutableStateOf("") }
    var password2fa by remember { mutableStateOf("") }
    var qrExpanded by rememberSaveable { mutableStateOf(false) }
    var countryDial by rememberSaveable { mutableStateOf("+55") }
    var countryName by rememberSaveable { mutableStateOf("Brasil") }
    var showCountryPicker by rememberSaveable { mutableStateOf(false) }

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
                            countryDial = countryDial,
                            countryName = countryName,
                            onCountrySelected = { dial, name -> countryDial = dial; countryName = name },
                            showCountryPicker = showCountryPicker,
                            onShowCountryPicker = { showCountryPicker = true },
                            onDismissCountryPicker = { showCountryPicker = false },
                            viewModel = loginViewModel,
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
                            countryDial = countryDial,
                            countryName = countryName,
                            onCountrySelected = { dial, name -> countryDial = dial; countryName = name },
                            showCountryPicker = showCountryPicker,
                            onShowCountryPicker = { showCountryPicker = true },
                            onDismissCountryPicker = { showCountryPicker = false },
                        viewModel = loginViewModel,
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
            .padding(TeleVaultSpacing.Space12),
        contentAlignment = Alignment.CenterStart,
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(TeleVaultSpacing.Space6)) {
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
            Text("TeleVault", style = TeleVaultTypography.HeadlineMedium, color = TeleVaultColors.OnBackground)
            Text(
                "Seu armazenamento privado, cifrado de ponta a ponta e hospedado no Telegram.",
                style = TeleVaultTypography.BodyMedium,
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
    countryDial: String,
    countryName: String,
    onCountrySelected: (String, String) -> Unit,
    showCountryPicker: Boolean,
    onShowCountryPicker: () -> Unit,
    onDismissCountryPicker: () -> Unit,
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
            .padding(horizontal = TeleVaultSpacing.Space6, vertical = TeleVaultSpacing.Space8),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(20.dp),
    ) {
        // Hero: cadeado 64dp ciano (deltas §2 — sem tile de fundo).
        Icon(
            Icons.Default.Lock,
            contentDescription = "TeleVault",
            tint = TeleVaultColors.AccentCyan,
            modifier = Modifier.size(64.dp),
        )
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
                        CountryPhoneField(
                            countryDial = countryDial,
                            countryName = countryName,
                            onPickCountry = onShowCountryPicker,
                            value = phone,
                            onValueChange = onPhoneChange,
                        )
                        TeleVaultButton(
                            text = if (state is LoginViewModel.UiState.SendingCode) "Enviando..." else "Enviar código",
                            onClick = { keyboard?.hide(); viewModel.sendCode(countryDial + phone.filter { it.isDigit() }) },
                            fullWidth = true,
                            size = com.televault.ui.components.ButtonSize.Large,
                            loading = state is LoginViewModel.UiState.SendingCode,
                            enabled = phone.filter { it.isDigit() }.length >= 9,
                        )
                        OrDivider()
                        val realPort = viewModel.effectivePort != null
                        val qrState = state
                        val qrVisible = qrExpanded ||
                            qrState is LoginViewModel.UiState.QrWaiting ||
                            qrState is LoginViewModel.UiState.RequestingQr
                        // Com credenciais: QR real do TDLib (link tg://login?token=...).
                        // Sem credenciais (demo): QR demonstrativo local.
                        TeleVaultButton(
                            text = if (qrVisible) "Ocultar QR Code" else "Entrar via QR Code",
                            onClick = {
                                if (!realPort) return@TeleVaultButton onToggleQr()
                                if (qrState is LoginViewModel.UiState.QrWaiting) viewModel.cancelQr()
                                else viewModel.startQrLogin()
                            },
                            variant = ButtonVariant.Outline,
                            fullWidth = true,
                            leadingIcon = Icons.Default.QrCode2,
                        )
                        AnimatedVisibility(visible = qrVisible) {
                            QrPanel(
                                link = (qrState as? LoginViewModel.UiState.QrWaiting)?.link,
                                requesting = qrState is LoginViewModel.UiState.RequestingQr,
                            )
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

                    is LoginViewModel.UiState.SigningIn -> {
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

                    is LoginViewModel.UiState.NeedPassword,
                    is LoginViewModel.UiState.CheckingPassword -> {
                        Text(
                            "Confirme sua senha 2FA na janela de autenticação.",
                            style = TeleVaultTypography.BodySmall,
                            color = TeleVaultColors.OnBackgroundSecondary,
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

                    is LoginViewModel.UiState.RequestingQr,
                    is LoginViewModel.UiState.QrWaiting -> {
                        // QR real do TDLib: o painel abaixo mostra o link
                        // tg://login?token=... e aguarda a confirmação.
                        Text("Entrar com QR Code", style = TeleVaultTypography.TitleMedium)
                        Text(
                            "Abra o Telegram no outro aparelho e confirme o login.",
                            style = TeleVaultTypography.BodySmall,
                            color = TeleVaultColors.OnBackgroundSecondary,
                        )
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
        if (showCountryPicker) {
            CountryPickerDialog(
                selectedDial = countryDial,
                onSelect = { dial, name -> onCountrySelected(dial, name); onDismissCountryPicker() },
                onDismiss = onDismissCountryPicker,
            )
        }
        if (state is LoginViewModel.UiState.NeedPassword || state is LoginViewModel.UiState.CheckingPassword) {
            TwoFactorDialog(
                password = password2fa,
                onPasswordChange = onPassword2faChange,
                checking = state is LoginViewModel.UiState.CheckingPassword,
                onConfirm = { keyboard?.hide(); viewModel.checkPassword(password2fa) },
                onCancel = { viewModel.backToPhone(); onPassword2faChange("") },
            )
        }
    }
}

/**
 * QR de login. [link] != null → QR REAL do TDLib (`tg://login?token=...`,
 * RequestQrCodeAuthentication); null → QR demonstrativo local (modo demo).
 */
@Composable
private fun QrPanel(link: String? = null, requesting: Boolean = false) {
    var nonce by rememberSaveable { mutableIntStateOf(0) }
    val payload = link ?: "televault://login?d=demo2026-$nonce"
    val matrix = remember(payload) { ZxingQr.encode(payload) }
    Column(
        modifier = Modifier.fillMaxWidth(),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        // Área 280×280dp branca com QR 210dp centralizado (deltas §2).
        Box(
            modifier = Modifier
                .size(280.dp)
                .clip(TeleVaultShapes.Medium)
                .background(Color.White)
                .padding(35.dp),
            contentAlignment = Alignment.Center,
        ) {
            if (requesting) {
                CircularProgressIndicator(color = TeleVaultColors.AccentCyan)
            } else {
                QrMatrixView(matrix, modifier = Modifier.size(210.dp))
            }
        }
        Text(
            if (requesting) "Gerando código QR..."
            else "Telegram → Configurações → Dispositivos → Conectar dispositivo",
            style = TeleVaultTypography.BodySmall,
            color = TeleVaultColors.OnBackgroundSecondary,
            textAlign = TextAlign.Center,
        )
        if (link != null) {
            Text(
                "Aguardando confirmação no outro aparelho...",
                style = TeleVaultTypography.MonoSmall,
                color = TeleVaultColors.Success,
                textAlign = TextAlign.Center,
            )
            return@Column
        }
        Text(
            payload,
            style = TeleVaultTypography.MonoSmall,
            color = TeleVaultColors.OnBackgroundTertiary,
            textAlign = TextAlign.Center,
        )
        TextButton(onClick = { nonce++ }) {
            Text("Gerar novo QR", style = TeleVaultTypography.LabelMedium)
        }
    }
}

/** Run horizontal de módulos pretos numa linha do QR (M8). */
private data class QrRun(val row: Int, val startCol: Int, val endCol: Int)

/** Mescla módulos consecutivos em runs: ~44k células → ~2k retângulos (M8). */
private fun qrRuns(matrix: com.google.zxing.common.BitMatrix): List<QrRun> {
    val runs = ArrayList<QrRun>()
    for (row in 0 until matrix.height) {
        var col = 0
        while (col < matrix.width) {
            if (!matrix.get(col, row)) {
                col++
                continue
            }
            var end = col
            while (end < matrix.width && matrix.get(end, row)) end++
            runs.add(QrRun(row, col, end))
            col = end
        }
    }
    return runs
}

/** Desenha o BitMatrix do ZXing por runs cacheados em `remember` (QR real, spec 01). */
@Composable
private fun QrMatrixView(matrix: com.google.zxing.common.BitMatrix, modifier: Modifier = Modifier) {
    val runs = remember(matrix) { qrRuns(matrix) }
    Canvas(modifier = modifier.semantics { contentDescription = "Código QR de login" }) {
        val cols = matrix.width
        val rows = matrix.height
        val cell = size.minDimension / maxOf(cols, rows)
        val offsetX = (size.width - cell * cols) / 2f
        val offsetY = (size.height - cell * rows) / 2f
        for (run in runs) {
            drawRect(
                color = Color.Black,
                topLeft = Offset(offsetX + run.startCol * cell, offsetY + run.row * cell),
                size = Size((run.endCol - run.startCol) * cell + 0.5f, cell + 0.5f),
            )
        }
    }
}

private data class CountryOption(val name: String, val code: String, val dial: String)

private val CountryOptions = listOf(
    CountryOption("Brasil", "BR", "+55"),
    CountryOption("Portugal", "PT", "+351"),
    CountryOption("Estados Unidos", "US", "+1"),
    CountryOption("Alemanha", "DE", "+49"),
    CountryOption("França", "FR", "+33"),
    CountryOption("Espanha", "ES", "+34"),
    CountryOption("Itália", "IT", "+39"),
    CountryOption("Reino Unido", "GB", "+44"),
    CountryOption("Argentina", "AR", "+54"),
    CountryOption("México", "MX", "+52"),
    CountryOption("Japão", "JP", "+81"),
    CountryOption("Índia", "IN", "+91"),
)

/** Código ISO do país a partir do dial (chip país: "BR +55 ▾"). */
private fun countryCodeFor(dial: String): String =
    CountryOptions.firstOrNull { it.dial == dial }?.code ?: dial

@Composable
private fun CountryPhoneField(
    countryDial: String,
    countryName: String,
    onPickCountry: () -> Unit,
    value: String,
    onValueChange: (String) -> Unit,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // Chip país: pill 4×10dp, 11sp ciano @15% com borda ciano @50%.
        // P1: mesmo padrão do TeleVaultFilterChip — alvo 48dp fora da pintura.
        Row(
            modifier = Modifier
                .minimumInteractiveComponentSize()
                .clip(TeleVaultShapes.Full)
                .background(TeleVaultColors.AccentCyan.copy(alpha = 0.15f))
                .border(1.dp, TeleVaultColors.AccentCyan.copy(alpha = 0.5f), TeleVaultShapes.Full)
                .clickable(onClick = onPickCountry)
                .padding(horizontal = 10.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                "${countryCodeFor(countryDial)} $countryDial",
                style = TeleVaultTypography.LabelSmall,
                color = TeleVaultColors.AccentCyan,
                maxLines = 1,
            )
            Icon(
                Icons.Default.KeyboardArrowDown,
                contentDescription = "Escolher país (${countryName})",
                tint = TeleVaultColors.AccentCyan,
                modifier = Modifier.size(16.dp),
            )
        }
        TeleVaultTextField(
            modifier = Modifier.weight(1f),
            value = value,
            onValueChange = { onValueChange(it.filter { ch -> ch.isDigit() }) },
            label = "Telefone",
            placeholder = if (countryDial == "+55") "(11) 99999-9999" else "Número nacional",
            leadingIcon = Icons.Default.Phone,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Phone, imeAction = ImeAction.Done),
        )
    }
}

@OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)
@Composable
private fun CountryPickerDialog(
    selectedDial: String,
    onSelect: (String, String) -> Unit,
    onDismiss: () -> Unit,
) {
    // Spec 01 / deltas §2: country picker em BottomSheet (radius 12dp topo, bg #181C23).
    androidx.compose.material3.ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = TeleVaultColors.Tonal1,
        shape = RoundedCornerShape(topStart = 12.dp, topEnd = 12.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = TeleVaultSpacing.ScreenPadding)
                .padding(bottom = TeleVaultSpacing.ScreenPadding),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text("País do número", style = TeleVaultTypography.TitleMedium, color = TeleVaultColors.OnBackground)
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 420.dp)
                    .verticalScroll(rememberScrollState()),
            ) {
                CountryOptions.forEach { option ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 48.dp)
                            .clickable { onSelect(option.dial, option.name) }
                            .padding(vertical = 12.dp, horizontal = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            option.name,
                            style = TeleVaultTypography.BodyLarge,
                            color = TeleVaultColors.OnBackground,
                            modifier = Modifier.weight(1f),
                        )
                        if (option.dial == selectedDial) {
                            Icon(
                                Icons.Default.CheckCircle,
                                contentDescription = "Selecionado",
                                tint = TeleVaultColors.AccentCyan,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                        Text(option.dial, style = TeleVaultTypography.MonoSmall, color = MaterialTheme.colorScheme.primary)
                    }
                }
            }
        }
    }
}

@Composable
private fun TwoFactorDialog(
    password: String,
    onPasswordChange: (String) -> Unit,
    checking: Boolean,
    onConfirm: () -> Unit,
    onCancel: () -> Unit,
) {
    var visible by rememberSaveable { mutableStateOf(false) }
    AlertDialog(
        shape = TeleVaultShapes.Medium,
        onDismissRequest = onCancel,
        title = { Text("Autenticação de dois fatores") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(
                    "Digite sua senha 2FA do Telegram.",
                    style = TeleVaultTypography.BodySmall,
                    color = TeleVaultColors.OnBackgroundSecondary,
                )
                TeleVaultTextField(
                    value = password,
                    onValueChange = onPasswordChange,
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
                if (checking) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = TeleVaultColors.AccentCyan)
                        Text("Verificando senha 2FA...", style = TeleVaultTypography.BodySmall, color = TeleVaultColors.OnBackgroundSecondary)
                    }
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onConfirm, enabled = password.isNotBlank() && !checking) {
                Text("Confirmar", style = TeleVaultTypography.LabelMedium)
            }
        },
        dismissButton = {
            TextButton(onClick = onCancel, enabled = !checking) {
                Text("Cancelar", style = TeleVaultTypography.LabelMedium)
            }
        },
    )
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
