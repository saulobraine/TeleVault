package com.televault.ui.login

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class QrCodeGeneratorTest {

    private fun at(modules: BooleanArray, row: Int, col: Int): Boolean = modules[row * 33 + col]

    @Test
    fun `matriz tem tamanho 33x33 da versao 4`() {
        val modules = QrCodeGenerator.encode("televault://login?d=demo2026-0")
        assertEquals(33 * 33, modules.size)
    }

    @Test
    fun `padroes de finder nos tres cantos`() {
        val modules = QrCodeGenerator.encode("televault://login?d=demo2026-0")
        // origem (linha, coluna) dos tres finders 7x7
        val origins = listOf(0 to 0, 0 to 26, 26 to 0)
        for ((originRow, originCol) in origins) {
            for (dr in 0..6) {
                for (dc in 0..6) {
                    val onBorder = dr == 0 || dr == 6 || dc == 0 || dc == 6
                    val inCenter = dr in 2..4 && dc in 2..4
                    val expected = onBorder || inCenter
                    assertEquals(
                        "finder em ($originRow,$originCol) celula ($dr,$dc)",
                        expected,
                        at(modules, originRow + dr, originCol + dc),
                    )
                }
            }
        }
    }

    @Test
    fun `timing alterna entre os finders`() {
        val modules = QrCodeGenerator.encode("televault://login?d=demo2026-0")
        for (index in 8..24) {
            val expected = index % 2 == 0
            assertEquals("timing linha em $index", expected, at(modules, 6, index))
            assertEquals("timing coluna em $index", expected, at(modules, index, 6))
        }
    }

    @Test
    fun `formatacao BCH valida e consistente nas duas copias`() {
        val modules = QrCodeGenerator.encode("televault://login?d=demo2026-0")
        val copy1 = formatBitsFrom(modules, firstCopy = true)
        val copy2 = formatBitsFrom(modules, firstCopy = false)
        assertEquals(copy1, copy2)
        val unmasked = copy1 xor 0x5412
        assertEquals(0, unmasked % 0x537)
        // 5 bits de dados = EC M (00) + mascara 0 (000)
        assertEquals(0, unmasked ushr 10)
    }

    private fun formatBitsFrom(modules: BooleanArray, firstCopy: Boolean): Int {
        // Mapeamento padrao de colocacao: bit i (LSB) nas posicoes abaixo.
        val size = 33
        val positions: List<Pair<Int, Int>> = if (firstCopy) {
            (0..5).map { 8 to it } + listOf(8 to 7, 8 to 8, 7 to 8) + (9..14).map { (14 - it) to 8 }
        } else {
            (0..6).map { (size - 1 - it) to 8 } + (7..14).map { 8 to (size - 15 + it) }
        }
        var bits = 0
        for ((index, pos) in positions.withIndex()) {
            if (at(modules, pos.first, pos.second)) bits = bits or (1 shl index)
        }
        return bits
    }

    @Test
    fun `codewords satisfazem Reed-Solomon com sindrome zero`() {
        val codewords = QrCodeGenerator.codewords("televault://login?d=demo2026-0")
        assertEquals(100, codewords.size)
        // desentrela: pares (blockA, blockB) - primeiros 64 dados, depois 36 EC
        val dataA = (0 until 64 step 2).map { codewords[it] }
        val dataB = (1 until 64 step 2).map { codewords[it] }
        val ecA = (64 until 100 step 2).map { codewords[it] }
        val ecB = (65 until 100 step 2).map { codewords[it] }
        assertTrue("sindrome A", syndromeIsZero(dataA + ecA))
        assertTrue("sindrome B", syndromeIsZero(dataB + ecB))
    }

    private fun syndromeIsZero(block: List<Int>): Boolean {
        // GF(256) primitivo 0x11D, gerador 2. Avalia o polinomio nas raizes alpha^0..alpha^17.
        val exp = IntArray(512)
        val log = IntArray(256)
        var x = 1
        for (i in 0..254) {
            exp[i] = x
            log[x] = i
            x = x shl 1
            if (x and 0x100 != 0) x = x xor 0x11D
        }
        for (i in 255..511) exp[i] = exp[i - 255]
        fun mul(a: Int, b: Int): Int = if (a == 0 || b == 0) 0 else exp[log[a] + log[b]]
        for (rootIndex in 0..17) {
            // Horner: coeficientes da maior potencia (primeiro codeword) ate a constante
            var acc = block[0]
            for (i in 1 until block.size) {
                acc = mul(acc, exp[rootIndex]) xor block[i]
            }
            if (acc != 0) return false
        }
        return true
    }

    @Test
    fun `payload acima de 62 bytes e rejeitado`() {
        assertThrows(IllegalArgumentException::class.java) {
            QrCodeGenerator.encode("x".repeat(63))
        }
    }

    @Test
    fun `deterministico para mesmo payload`() {
        val first = QrCodeGenerator.encode("televault://login?d=demo2026-7")
        val second = QrCodeGenerator.encode("televault://login?d=demo2026-7")
        assertTrue(first.contentEquals(second))
    }
}
