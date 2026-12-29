package com.televault.ui.login

import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel

/**
 * QR real via ZXing (spec 01: "QR 280dp · ZXing", deltas §2).
 *
 * [QrCodeGenerator] (encoder próprio, sem dependência) fica como fallback
 * histórico/testável; a UI usa ZXing porque é o padrão lido pelo Telegram.
 * `MARGIN = 1` módulo: o board já desenha a zona silenciosa pelo padding
 * branco do container de 280dp.
 */
object ZxingQr {

    /** Lado em px do BitMatrix gerado (o board escala para 210dp). */
    const val MATRIX_SIZE = 210

    fun encode(payload: String, size: Int = MATRIX_SIZE): com.google.zxing.common.BitMatrix {
        val hints = mapOf(
            EncodeHintType.ERROR_CORRECTION to ErrorCorrectionLevel.M,
            EncodeHintType.MARGIN to 1,
            EncodeHintType.CHARACTER_SET to "UTF-8",
        )
        return QRCodeWriter().encode(payload, BarcodeFormat.QR_CODE, size, size, hints)
    }
}
