package com.televault.ui.login

import com.google.zxing.BinaryBitmap
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Item 2 da matriz: o QR do Login deixou de ser pseudo-QR e passou a ser
 * ZXing de verdade (deltas §2 — "QR real: área 280×280dp, QR 210dp, ZXing").
 *
 * Prova de ida-e-volta sem aparelho: codifica o payload com [ZxingQr],
 * converte o BitMatrix para luminância e decodifica com o QRCodeReader do
 * próprio ZXing. Se o matriz estivesse errado (finder/máscara/EC), a leitura
 * falharia.
 */
class ZxingQrTest {

    private fun toLuminance(matrix: com.google.zxing.common.BitMatrix): IntArray {
        val width = matrix.width
        val height = matrix.height
        val pixels = IntArray(width * height)
        for (y in 0 until height) {
            for (x in 0 until width) {
                pixels[y * width + x] = if (matrix.get(x, y)) 0xFF000000.toInt() else 0xFFFFFFFF.toInt()
            }
        }
        return pixels
    }

    private fun decode(matrix: com.google.zxing.common.BitMatrix): String {
        val source = RGBLuminanceSource(matrix.width, matrix.height, toLuminance(matrix))
        val bitmap = BinaryBitmap(HybridBinarizer(source))
        return QRCodeReader().decode(bitmap).text
    }

    @Test
    fun `qr de login codifica e decodifica o mesmo payload`() {
        val payload = "televault://login?d=demo2026-0"
        val matrix = ZxingQr.encode(payload)
        assertEquals(payload, decode(matrix))
    }

    @Test
    fun `matriz tem o tamanho pedido e o finder ocupa um bloco quadrado`() {
        val matrix = ZxingQr.encode("televault://login?d=abc", size = 210)
        assertEquals(210, matrix.width)
        assertEquals(210, matrix.height)
        // Quiet zone branca na borda (MARGIN = 1 módulo).
        assertTrue("borda externa é a quiet zone branca", !matrix.get(0, 0))
        // Primeiro pixel preto marca o finder: 7 módulos × escala em x e y,
        // quadrado e com pelo menos 7 px de lado.
        var firstX = -1
        var firstY = -1
        loop@ for (y in 0 until matrix.height) {
            for (x in 0 until matrix.width) {
                if (matrix.get(x, y)) {
                    firstX = x
                    firstY = y
                    break@loop
                }
            }
        }
        assertTrue("matriz deve ter área preta", firstX >= 0)
        var runX = 0
        while (firstX + runX < matrix.width && matrix.get(firstX + runX, firstY)) runX++
        var runY = 0
        while (firstY + runY < matrix.height && matrix.get(firstX, firstY + runY)) runY++
        assertTrue("finder deve ter lado >= 7px (foi $runX x $runY)", runX >= 7 && runY >= 7)
        assertEquals("finder é quadrado", runX, runY)
    }

    @Test
    fun `payloads diferentes geram matrizes diferentes`() {
        val first = ZxingQr.encode("televault://login?d=demo2026-1")
        val second = ZxingQr.encode("televault://login?d=demo2026-2")
        val equal = (0 until first.width).all { x ->
            (0 until first.height).all { y -> first.get(x, y) == second.get(x, y) }
        }
        assertTrue("QRs de nonces diferentes não podem ser iguais", !equal)
    }
}
