package com.televault.ui.components

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.material.icons.filled.FactCheck
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.CloudDownload
import androidx.compose.material.icons.filled.CloudUpload
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.Description
import androidx.compose.material.icons.filled.ErrorOutline
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.Sync
import androidx.compose.material.icons.filled.UploadFile
import androidx.compose.material.icons.filled.Verified
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.televault.ui.theme.TeleVaultColors
import com.televault.ui.theme.TeleVaultShapes
import com.televault.ui.theme.TeleVaultSpacing
import com.televault.ui.theme.TeleVaultTypography
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.roundToInt

// ==========================================================================
// TONES
// ==========================================================================

enum class Tone { Primary, Success, Warning, Error, Neutral, Info }

@Composable
fun Tone.color(): Color = when (this) {
    Tone.Primary -> TeleVaultColors.AccentCyan
    Tone.Success -> TeleVaultColors.Success
    Tone.Warning -> TeleVaultColors.Warning
    Tone.Error -> TeleVaultColors.Error
    Tone.Neutral -> MaterialTheme.colorScheme.onSurfaceVariant
    Tone.Info -> TeleVaultColors.AccentCyan
}

// ==========================================================================
// BUTTONS
// ==========================================================================

enum class ButtonVariant { Primary, Secondary, Outline, Ghost, Danger, OutlineDanger }
enum class ButtonSize { Small, Medium, Large }

@Composable
fun TeleVaultButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    variant: ButtonVariant = ButtonVariant.Primary,
    size: ButtonSize = ButtonSize.Medium,
    enabled: Boolean = true,
    loading: Boolean = false,
    leadingIcon: ImageVector? = null,
    fullWidth: Boolean = false,
) {
    val height = when (size) {
        // 48dp minimo em todos os tamanhos (alvo de toque acessivel).
        ButtonSize.Small -> 48.dp
        ButtonSize.Medium -> 48.dp
        ButtonSize.Large -> 48.dp
    }
    val hPad = when (size) {
        ButtonSize.Small -> 12.dp
        ButtonSize.Medium -> 16.dp
        ButtonSize.Large -> 24.dp
    }
    val base = if (fullWidth) modifier.fillMaxWidth() else modifier
    val content: @Composable () -> Unit = {
        if (loading) {
            CircularProgressIndicator(
                modifier = Modifier.size(16.dp),
                strokeWidth = 2.dp,
                color = if (variant == ButtonVariant.Primary) TeleVaultColors.OnAccentCyan else MaterialTheme.colorScheme.primary,
            )
            Spacer(Modifier.width(8.dp))
        } else if (leadingIcon != null) {
            Icon(leadingIcon, contentDescription = null, modifier = Modifier.size(18.dp))
            Spacer(Modifier.width(8.dp))
        }
        Text(text = text, style = TeleVaultTypography.LabelLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }

    when (variant) {
        ButtonVariant.Primary, ButtonVariant.Danger, ButtonVariant.Secondary -> {
            val container = when (variant) {
                // Destrutivo preenchido: #93000A com texto #FFB4AB (deltas §0.1).
                ButtonVariant.Danger -> TeleVaultColors.ErrorContainer
                ButtonVariant.Secondary -> TeleVaultColors.AccentMint
                else -> MaterialTheme.colorScheme.primary
            }
            val onContainer = when (variant) {
                ButtonVariant.Danger -> TeleVaultColors.OnErrorContainer
                ButtonVariant.Secondary -> TeleVaultColors.OnAccentMint
                else -> MaterialTheme.colorScheme.onPrimary
            }
            Button(
                onClick = onClick,
                modifier = base.height(height),
                enabled = enabled && !loading,
                shape = TeleVaultShapes.Medium,
                contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = hPad),
                colors = ButtonDefaults.buttonColors(
                    containerColor = container,
                    contentColor = onContainer,
                    disabledContainerColor = container.copy(alpha = 0.35f),
                    disabledContentColor = onContainer.copy(alpha = 0.6f),
                ),
            ) { content() }
        }

        ButtonVariant.Outline -> OutlinedButton(
            onClick = onClick,
            modifier = base.height(height),
            enabled = enabled && !loading,
            shape = TeleVaultShapes.Medium,
            contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = hPad),
            colors = ButtonDefaults.outlinedButtonColors(
                contentColor = MaterialTheme.colorScheme.onSurface,
                disabledContentColor = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.5f),
            ),
            border = androidx.compose.foundation.BorderStroke(
                1.dp,
                if (enabled) MaterialTheme.colorScheme.outline else MaterialTheme.colorScheme.outlineVariant,
            ),
        ) { content() }

        // Outlined danger: bg surfaceContainer + texto #FFB4AB (gatilho destrutivo).
        ButtonVariant.OutlineDanger -> OutlinedButton(
            onClick = onClick,
            modifier = base.height(height),
            enabled = enabled && !loading,
            shape = TeleVaultShapes.Medium,
            contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = hPad),
            colors = ButtonDefaults.outlinedButtonColors(
                containerColor = MaterialTheme.colorScheme.surfaceContainer,
                contentColor = TeleVaultColors.Error,
                disabledContentColor = TeleVaultColors.Error.copy(alpha = 0.5f),
            ),
            border = androidx.compose.foundation.BorderStroke(
                1.dp,
                if (enabled) TeleVaultColors.Error.copy(alpha = 0.6f) else MaterialTheme.colorScheme.outlineVariant,
            ),
        ) { content() }

        ButtonVariant.Ghost -> TextButton(
            onClick = onClick,
            modifier = base.height(height),
            enabled = enabled && !loading,
            shape = TeleVaultShapes.Medium,
            contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = hPad),
            colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.primary),
        ) { content() }
    }
}

// ==========================================================================
// CHIPS / BADGES
// ==========================================================================

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun StatusChip(
    text: String,
    tone: Tone = Tone.Neutral,
    icon: ImageVector? = null,
    modifier: Modifier = Modifier,
) {
    val c = tone.color()
    Row(
        modifier = modifier
            .clip(TeleVaultShapes.Full)
            .background(c.copy(alpha = 0.14f))
            .border(1.dp, c.copy(alpha = 0.45f), TeleVaultShapes.Full)
            .padding(horizontal = 10.dp, vertical = 3.dp),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (icon != null) Icon(icon, contentDescription = null, tint = c, modifier = Modifier.size(12.dp))
        Text(text = text, style = TeleVaultTypography.LabelSmall, color = c, maxLines = 1)
    }
}

@Composable
fun TeleVaultBadge(
    text: String,
    tone: Tone = Tone.Primary,
    modifier: Modifier = Modifier,
) {
    val c = tone.color()
    Box(
        modifier = modifier
            .clip(TeleVaultShapes.Full)
            .background(c)
            .padding(horizontal = 8.dp, vertical = 2.dp),
    ) {
        Text(
            text = text,
            style = TeleVaultTypography.LabelSmall,
            color = if (tone == Tone.Neutral) Color.Black else Color.Black,
            maxLines = 1,
        )
    }
}

@Composable
fun TeleVaultFilterChip(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    count: Int? = null,
) {
    val accent = MaterialTheme.colorScheme.primary
    // P1 (auditoria visual, Prisma): o chip é pílula slim (~24dp: padding 4×10dp,
    // texto 11sp). O alvo de toque 48dp vem do minimumInteractiveComponentSize
    // no container externo — antes o padding vertical 14dp + heightIn(48dp)
    // pintavam um oval de 48dp, divergindo do frame.
    Box(
        modifier = modifier
            .minimumInteractiveComponentSize()
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Row(
            modifier = Modifier
                .clip(TeleVaultShapes.Full)
                .background(if (selected) accent.copy(alpha = 0.16f) else MaterialTheme.colorScheme.surfaceContainer)
                .border(
                    1.dp,
                    if (selected) accent else MaterialTheme.colorScheme.outlineVariant,
                    TeleVaultShapes.Full,
                )
                .padding(horizontal = 10.dp, vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (icon != null) {
                Icon(
                    icon,
                    contentDescription = null,
                    tint = if (selected) accent else MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(14.dp),
                )
            }
            Text(
                text = label,
                style = TeleVaultTypography.LabelSmall,
                color = if (selected) accent else MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                softWrap = false,
            )
            if (count != null) {
                Text(
                    text = count.toString(),
                    style = TeleVaultTypography.MonoSmall,
                    color = if (selected) accent else MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

// ==========================================================================
// CONTAINERS
// ==========================================================================

@Composable
fun SubCard(
    modifier: Modifier = Modifier,
    onClick: (() -> Unit)? = null,
    padding: Dp = TeleVaultSpacing.CardPadding,
    containerColor: Color = MaterialTheme.colorScheme.surfaceContainerHigh,
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(TeleVaultShapes.Medium)
            .background(containerColor)
            .border(1.dp, MaterialTheme.colorScheme.outlineVariant, TeleVaultShapes.Medium)
            .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
            .padding(padding),
        content = content,
    )
}

@Composable
fun SectionHeader(
    title: String,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    trailing: (@Composable () -> Unit)? = null,
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(top = TeleVaultSpacing.GapLarge, bottom = TeleVaultSpacing.GapTiny),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(modifier = Modifier.weight(1f)) {
            // Título de seção: mono caps 10sp/600 ciano (deltas §0.2).
            Text(text = title, style = TeleVaultTypography.SectionTitle, color = MaterialTheme.colorScheme.primary)
            subtitle?.let {
                Text(text = it, style = TeleVaultTypography.BodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        trailing?.invoke()
    }
}

@Composable
fun InfoRow(
    label: String,
    value: String,
    modifier: Modifier = Modifier,
    mono: Boolean = false,
    onCopy: (() -> Unit)? = null,
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(vertical = 4.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.Top,
    ) {
        Text(text = label, style = TeleVaultTypography.BodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Spacer(Modifier.width(12.dp))
        Text(
            text = value,
            style = if (mono) TeleVaultTypography.MonoSmall else TeleVaultTypography.BodyMedium,
            color = MaterialTheme.colorScheme.onSurface,
            textAlign = TextAlign.End,
        )
        if (onCopy != null) {
            IconButton(onClick = onCopy) {
                Icon(Icons.Default.ContentCopy, contentDescription = "Copiar " + label, tint = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

@Composable
fun ToggleRow(
    title: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    enabled: Boolean = true,
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(modifier = Modifier.weight(1f)) {
            Text(text = title, style = TeleVaultTypography.BodyLarge, color = MaterialTheme.colorScheme.onSurface)
            subtitle?.let {
                Text(text = it, style = TeleVaultTypography.BodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        Switch(
            checked = checked,
            onCheckedChange = onCheckedChange,
            // Switch e o unico interativo sem rotulo proprio na arvore (titulo e
            // irmao); contentDescription liga o toggle ao titulo sem fundir os nos.
            modifier = Modifier.semantics { contentDescription = title },
            enabled = enabled,
            colors = SwitchDefaults.colors(
                checkedThumbColor = TeleVaultColors.OnAccentCyan,
                checkedTrackColor = MaterialTheme.colorScheme.primary,
                uncheckedThumbColor = MaterialTheme.colorScheme.onSurfaceVariant,
                uncheckedTrackColor = MaterialTheme.colorScheme.surfaceContainerHighest,
                uncheckedBorderColor = MaterialTheme.colorScheme.outline,
            ),
        )
    }
}

@Composable
fun TeleVaultDivider(modifier: Modifier = Modifier) {
    HorizontalDivider(modifier = modifier, color = MaterialTheme.colorScheme.outlineVariant, thickness = 1.dp)
}

// ==========================================================================
// TEXT FIELD / SEARCH
// ==========================================================================

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TeleVaultTextField(
    value: String,
    onValueChange: (String) -> Unit,
    modifier: Modifier = Modifier,
    label: String? = null,
    placeholder: String? = null,
    leadingIcon: ImageVector? = null,
    trailingIcon: (@Composable () -> Unit)? = null,
    isError: Boolean = false,
    errorText: String? = null,
    helperText: String? = null,
    visualTransformation: androidx.compose.ui.text.input.VisualTransformation = androidx.compose.ui.text.input.VisualTransformation.None,
    keyboardOptions: androidx.compose.foundation.text.KeyboardOptions = androidx.compose.foundation.text.KeyboardOptions.Default,
    singleLine: Boolean = true,
    enabled: Boolean = true,
    readOnly: Boolean = false,
) {
    // Caminho II (re-aceite S4-5, BOM 2024.10.01): o OutlinedTextField M3 expoe o no
    // editavel como folha separada — semantics externo vira irmao (provado: teste
    // instrumentado, no #24 sem CD/stateDesc, label so como Text fundido) e
    // clearAndSetSemantics apaga o EditText da arvore. Correcao: BasicTextField
    // direto, cujo no exposto E o editavel, com contentDescription=label aplicado
    // no proprio campo; DecorationBox do M3 mantem borda/label/placeholder/icones.
    // Waiver anterior 'EditText-sem-CD-BOM-2024.10.01' substituido por esta prova.
    Column(modifier = modifier.fillMaxWidth()) {
        val interactionSource = remember { MutableInteractionSource() }
        val fieldColors = OutlinedTextFieldDefaults.colors(
            focusedBorderColor = MaterialTheme.colorScheme.primary,
            unfocusedBorderColor = MaterialTheme.colorScheme.outline,
            errorBorderColor = MaterialTheme.colorScheme.error,
            focusedLabelColor = MaterialTheme.colorScheme.primary,
            unfocusedLabelColor = MaterialTheme.colorScheme.onSurfaceVariant,
            cursorColor = MaterialTheme.colorScheme.primary,
            focusedContainerColor = MaterialTheme.colorScheme.surfaceContainer,
            unfocusedContainerColor = TeleVaultColors.Tonal1,
        )
        BasicTextField(
            value = value,
            onValueChange = onValueChange,
            // Shape §30 (caminho II): fundo clipado no Medium do DS via
            // OutlinedTextFieldDefaults.Container(shape=Medium) no decorationBox
            // custom abaixo; label flutuante/notch ficam FORA do clip (3 tentativas
            // de clip generico cortavam o texto — provado com print). CD=label
            // preservado no no editavel (teste instrumentado PhoneField verde).
            modifier = Modifier.fillMaxWidth()
                .then(if (label != null) Modifier.semantics { contentDescription = label } else Modifier),
            enabled = enabled,
            readOnly = readOnly,
            singleLine = singleLine,
            visualTransformation = visualTransformation,
            keyboardOptions = keyboardOptions,
            textStyle = TeleVaultTypography.BodyLarge.copy(
                color = if (enabled) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
            ),
            interactionSource = interactionSource,
            cursorBrush = androidx.compose.ui.graphics.SolidColor(MaterialTheme.colorScheme.primary),
            decorationBox = { innerTextField ->
                // Geometria preservada do DecorationBox (label notch + icones +
                // padding M3), com o fundo isolado: Container(shape=Medium)
                // desenha so fundo+borda clipados; o label flutua por cima,
                // fora de qualquer clip. fontScale 2.0: label/placeholder 1 linha.
                val focused by interactionSource.collectIsFocusedAsState()
                Box {
                    OutlinedTextFieldDefaults.Container(
                        enabled = enabled,
                        isError = isError,
                        interactionSource = interactionSource,
                        modifier = Modifier.matchParentSize(),
                        colors = fieldColors,
                        shape = TeleVaultShapes.Medium,
                    )
                    // Label do M3 (notch) desenhado sem clip: replica minima do
                    // DecorationBox — leading + campo + trailing com o padding
                    // padrao; placeholder so quando vazio (como o M3).
                    Row(
                        modifier = Modifier.padding(OutlinedTextFieldDefaults.contentPadding()),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        leadingIcon?.let {
                            Icon(it, contentDescription = null, modifier = Modifier.size(20.dp))
                        }
                        Box(Modifier.weight(1f)) {
                            if (value.isEmpty() && placeholder != null) {
                                Text(
                                    text = placeholder,
                                    style = TeleVaultTypography.BodyMedium,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    softWrap = false,
                                )
                            }
                            innerTextField()
                        }
                        trailingIcon?.invoke()
                    }
                    if (label != null) {
                        // Notch opaco (§31a + largura derivada + 1o frame):
                        // largura medida SINCRONAMENTE na 1a composicao via
                        // rememberTextMeasurer (sem flash de 8dp ate o
                        // onTextLayout); onTextLayout mantido so p/ fontScale/
                        // rotacao. Glyph por cima, sem clip.
                        val measurer = androidx.compose.ui.text.rememberTextMeasurer()
                        val density = androidx.compose.ui.platform.LocalDensity.current
                        var labelWidthPx by remember { mutableIntStateOf(0) }
                        val syncWidth = remember(label) {
                            measurer.measure(label, TeleVaultTypography.BodyMedium).size.width
                        }
                        val notchWidthPx = maxOf(syncWidth, labelWidthPx)
                        Box(
                            modifier = Modifier
                                .align(Alignment.TopStart)
                                .padding(start = 14.dp, top = 0.dp)
                                .height(3.dp)
                                .width(
                                    with(density) {
                                        ((notchWidthPx.toFloat() / density.density) + 8f).dp
                                    },
                                )
                                .background(fieldColors.unfocusedContainerColor),
                        )
                        Text(
                            text = label,
                            style = TeleVaultTypography.BodyMedium,
                            color = if (focused) MaterialTheme.colorScheme.primary
                            else MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            softWrap = false,
                            onTextLayout = { labelWidthPx = it.size.width },
                            modifier = Modifier
                                .align(Alignment.TopStart)
                                .padding(start = 16.dp, top = 2.dp),
                        )
                    }
                }
            },
        )
        val msg = errorText ?: helperText
        if (msg != null) {
            Text(
                text = msg,
                style = TeleVaultTypography.BodySmall,
                color = if (errorText != null) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(start = 12.dp, top = 4.dp),
            )
        }
    }
}

@Composable
fun SearchField(
    query: String,
    onQueryChange: (String) -> Unit,
    modifier: Modifier = Modifier,
    placeholder: String = "Buscar",
    onClose: (() -> Unit)? = null,
) {
    OutlinedTextField(
        value = query,
        onValueChange = onQueryChange,
        modifier = modifier.fillMaxWidth(),
        placeholder = { Text(placeholder, style = TeleVaultTypography.BodyMedium) },
        leadingIcon = { Icon(Icons.Default.Search, contentDescription = null, modifier = Modifier.size(20.dp)) },
        trailingIcon = if (onClose != null) {
            { IconButton(onClick = onClose) { Icon(Icons.Default.Close, contentDescription = "Fechar busca", modifier = Modifier.size(18.dp)) } }
        } else null,
        singleLine = true,
        textStyle = TeleVaultTypography.BodyMedium,
        shape = TeleVaultShapes.Full,
        colors = OutlinedTextFieldDefaults.colors(
            focusedBorderColor = MaterialTheme.colorScheme.primary,
            unfocusedBorderColor = MaterialTheme.colorScheme.outlineVariant,
            focusedContainerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
            unfocusedContainerColor = MaterialTheme.colorScheme.surfaceContainer,
        ),
    )
}

// ==========================================================================
// STATES
// ==========================================================================

@Composable
fun EmptyState(
    icon: ImageVector,
    title: String,
    description: String,
    modifier: Modifier = Modifier,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(TeleVaultSpacing.GapXLarge),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            modifier = Modifier
                .size(72.dp)
                .clip(TeleVaultShapes.Full)
                .background(MaterialTheme.colorScheme.primary.copy(alpha = 0.10f)),
            contentAlignment = Alignment.Center,
        ) {
            Icon(icon, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(32.dp))
        }
        Text(text = title, style = TeleVaultTypography.TitleMedium, textAlign = TextAlign.Center)
        Text(
            text = description,
            style = TeleVaultTypography.BodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
        )
        if (actionLabel != null && onAction != null) {
            TeleVaultButton(text = actionLabel, onClick = onAction, leadingIcon = Icons.Default.Add)
        }
    }
}

@Composable
fun ErrorState(
    message: String,
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(TeleVaultSpacing.GapXLarge),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Icon(Icons.Default.ErrorOutline, contentDescription = null, tint = MaterialTheme.colorScheme.error, modifier = Modifier.size(40.dp))
        Text("Algo deu errado", style = TeleVaultTypography.TitleMedium, color = MaterialTheme.colorScheme.error)
        Text(
            message,
            style = TeleVaultTypography.BodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
        )
        TeleVaultButton(text = "Tentar novamente", onClick = onRetry, variant = ButtonVariant.Outline)
    }
}

@Composable
fun ShimmerBox(
    modifier: Modifier = Modifier,
    shape: RoundedCornerShape = TeleVaultShapes.Small,
) {
    val transition = rememberInfiniteTransition(label = "shimmer")
    val alpha by transition.animateFloat(
        initialValue = 0.25f,
        targetValue = 0.55f,
        animationSpec = infiniteRepeatable(
            animation = tween(900, easing = LinearEasing),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "shimmerAlpha",
    )
    Box(
        modifier = modifier
            .background(MaterialTheme.colorScheme.surfaceContainerHighest.copy(alpha = alpha), shape)
            .clip(shape),
    )
}

@Composable
fun SkeletonCard(modifier: Modifier = Modifier) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(TeleVaultShapes.Medium)
            .background(MaterialTheme.colorScheme.surfaceContainerHigh)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
            ShimmerBox(Modifier.size(44.dp), TeleVaultShapes.Full)
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                ShimmerBox(Modifier.fillMaxWidth(0.45f).height(14.dp))
                ShimmerBox(Modifier.fillMaxWidth(0.7f).height(10.dp))
            }
        }
        ShimmerBox(Modifier.fillMaxWidth().height(10.dp))
    }
}

// ==========================================================================
// PROGRESS
// ==========================================================================

@Composable
fun ProgressRing(
    progress: Float,
    modifier: Modifier = Modifier,
    size: Dp = 120.dp,
    stroke: Dp = 8.dp,
    label: String? = null,
    sublabel: String? = null,
    color: Color = MaterialTheme.colorScheme.primary,
) {
    Box(modifier = modifier.size(size), contentAlignment = Alignment.Center) {
        CircularProgressIndicator(
            progress = { progress.coerceIn(0f, 1f) },
            modifier = Modifier.fillMaxSize(),
            strokeWidth = stroke,
            color = color,
            trackColor = MaterialTheme.colorScheme.surfaceContainerHighest,
        )
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Text(
                text = label ?: "${(progress * 100).roundToInt()}%",
                style = TeleVaultTypography.HeadlineLarge.copy(fontFamily = TeleVaultTypography.FontFamilyMono),
                color = MaterialTheme.colorScheme.onSurface,
            )
            sublabel?.let {
                Text(it, style = TeleVaultTypography.BodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

// ==========================================================================
// BOTTOM NAVIGATION
// ==========================================================================

data class BottomDestination(
    val route: String,
    val label: String,
    val icon: ImageVector,
)

val DefaultBottomDestinations = listOf(
    BottomDestination("drive", "Drive", Icons.Default.Folder),
    BottomDestination("sync", "Sync", Icons.Default.Sync),
    BottomDestination("transfers", "Envios", Icons.Default.CloudUpload),
    BottomDestination("audit", "Auditoria", Icons.Default.FactCheck),
    BottomDestination("settings", "Ajustes", Icons.Default.Settings),
)

@Composable
fun AppBottomBar(
    currentRoute: String,
    onNavigate: (String) -> Unit,
    destinations: List<BottomDestination> = DefaultBottomDestinations,
) {
    NavigationBar(containerColor = MaterialTheme.colorScheme.surfaceContainerLow) {
        destinations.forEach { dest ->
            val selected = currentRoute == dest.route
            NavigationBarItem(
                selected = selected,
                onClick = { if (!selected) onNavigate(dest.route) },
                icon = { Icon(dest.icon, contentDescription = dest.label, modifier = Modifier.size(22.dp)) },
                // fontScale 2.0: sem maxLines=1 o label quebra em 2 linhas
                // (Envios/Auditoria/Ajustes) e estoura a altura do item.
                label = {
                    Text(
                        text = dest.label,
                        style = TeleVaultTypography.LabelSmall,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        softWrap = false,
                    )
                },
                colors = NavigationBarItemDefaults.colors(
                    selectedIconColor = MaterialTheme.colorScheme.onPrimaryContainer,
                    selectedTextColor = MaterialTheme.colorScheme.primary,
                    indicatorColor = MaterialTheme.colorScheme.primary.copy(alpha = 0.16f),
                    unselectedIconColor = MaterialTheme.colorScheme.onSurfaceVariant,
                    unselectedTextColor = MaterialTheme.colorScheme.onSurfaceVariant,
                ),
            )
        }
    }
}

// ==========================================================================
// HELPERS
// ==========================================================================

fun formatBytes(bytes: Long): String {
    if (bytes < 1024) return "$bytes B"
    val kb = bytes / 1024.0
    if (kb < 1024) return String.format(Locale.US, "%.1f KB", kb)
    val mb = kb / 1024.0
    if (mb < 1024) return String.format(Locale.US, "%.1f MB", mb)
    val gb = mb / 1024.0
    return String.format(Locale.US, "%.2f GB", gb)
}

fun formatSpeed(bytesPerSecond: Long): String = formatBytes(bytesPerSecond) + "/s"

fun formatDuration(seconds: Long): String {
    if (seconds <= 0) return "--"
    val h = seconds / 3600
    val m = (seconds % 3600) / 60
    val s = seconds % 60
    return when {
        h > 0 -> "${h}h ${m}min"
        m > 0 -> "${m}min ${s}s"
        else -> "${s}s"
    }
}

fun formatTime(epochMs: Long): String =
    SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(Date(epochMs))

fun formatDate(epochMs: Long): String =
    SimpleDateFormat("dd/MM/yy HH:mm", Locale.getDefault()).format(Date(epochMs))

// ==========================================================================
// TOP BAR
// ==========================================================================

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TeleVaultTopBar(
    title: String,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    onBack: (() -> Unit)? = null,
    actions: @Composable androidx.compose.foundation.layout.RowScope.() -> Unit = {},
) {
    androidx.compose.material3.TopAppBar(
        modifier = modifier,
        title = {
            Column {
                Text(
                    text = title,
                    style = TeleVaultTypography.TitleLarge,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                subtitle?.let {
                    Text(
                        text = it,
                        style = TeleVaultTypography.BodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        },
        navigationIcon = {
            if (onBack != null) {
                IconButton(onClick = onBack) {
                    Icon(Icons.Default.ArrowBack, contentDescription = "Voltar")
                }
            }
        },
        actions = actions,
        colors = androidx.compose.material3.TopAppBarDefaults.topAppBarColors(
            containerColor = TeleVaultColors.Background,
            titleContentColor = MaterialTheme.colorScheme.onSurface,
            navigationIconContentColor = MaterialTheme.colorScheme.onSurface,
            actionIconContentColor = MaterialTheme.colorScheme.onSurface,
        ),
    )
}
