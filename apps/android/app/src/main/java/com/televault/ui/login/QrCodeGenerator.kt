package com.televault.ui.login

/**
 * Gerador QR mínimo: byte mode, Versão 4 (33x33), nível M, máscara 0 fixa,
 * 2 blocos de dados (32 cw) + 18 cw de EC por bloco = 100 codewords.
 *
 * Por que não ZXing: o artefato não está no cache Gradle e esta onda roda sem
 * rede. A matriz segue a especificação (Reed-Solomon sobre GF(256) primitivo
 * 0x11D, BCH de formato calculado, colocação padrão). Limitação registrada:
 * não há decoder disponível no host para provar a leitura por celular;
 * os testes unitários provam as propriedades estruturais (finders, timing,
 * BCH nas duas cópias e síndrome RS zero). Upgrade: trocar por ZXing quando
 * o cache/rede permitir — a assinatura `encode` não muda.
 */
object QrCodeGenerator {

    private const val SIZE = 33
    private const val DATA_CODEWORDS = 64
    private const val BLOCKS = 2
    private const val DATA_PER_BLOCK = 32
    private const val EC_PER_BLOCK = 18
    private const val MAX_PAYLOAD_BYTES = 62
    private const val ALIGNMENT_CENTER = 26

    private val expTable = IntArray(512)
    private val logTable = IntArray(256)

    init {
        var x = 1
        for (i in 0..254) {
            expTable[i] = x
            logTable[x] = i
            x = x shl 1
            if (x and 0x100 != 0) x = x xor 0x11D
        }
        for (i in 255..511) expTable[i] = expTable[i - 255]
    }

    fun encode(payload: String): BooleanArray {
        val modules = BooleanArray(SIZE * SIZE)
        val function = BooleanArray(SIZE * SIZE)

        fun setFunction(row: Int, col: Int, dark: Boolean) {
            if (row in 0 until SIZE && col in 0 until SIZE) {
                modules[row * SIZE + col] = dark
                function[row * SIZE + col] = true
            }
        }

        // Timing (finders sobrescrevem as extremidades)
        for (i in 0 until SIZE) {
            setFunction(6, i, i % 2 == 0)
            setFunction(i, 6, i % 2 == 0)
        }
        drawFinder(setFunctionRef(modules, function), 0, 0)
        drawFinder(setFunctionRef(modules, function), 0, SIZE - 7)
        drawFinder(setFunctionRef(modules, function), SIZE - 7, 0)
        drawAlignment(setFunctionRef(modules, function), ALIGNMENT_CENTER, ALIGNMENT_CENTER)
        drawFormat(setFunctionRef(modules, function), formatBits())

        val words = codewords(payload)
        var bitIndex = 0
        val totalBits = words.size * 8
        var right = SIZE - 1
        while (right >= 1) {
            if (right == 6) right--
            for (vert in 0 until SIZE) {
                for (j in 0..1) {
                    val col = right - j
                    val upward = ((right + 1) and 2) == 0
                    val row = if (upward) SIZE - 1 - vert else vert
                    val idx = row * SIZE + col
                    if (!function[idx]) {
                        val dataBit = bitIndex < totalBits &&
                            ((words[bitIndex ushr 3] ushr (7 - (bitIndex and 7))) and 1) != 0
                        val maskBit = (row + col) % 2 == 0
                        modules[idx] = dataBit xor maskBit
                        bitIndex++
                    }
                }
            }
            right -= 2
        }
        return modules
    }

    private fun setFunctionRef(modules: BooleanArray, function: BooleanArray): (Int, Int, Boolean) -> Unit =
        { row, col, dark ->
            if (row in 0 until SIZE && col in 0 until SIZE) {
                modules[row * SIZE + col] = dark
                function[row * SIZE + col] = true
            }
        }

    private fun drawFinder(set: (Int, Int, Boolean) -> Unit, originRow: Int, originCol: Int) {
        for (dr in -1..7) {
            for (dc in -1..7) {
                val separator = dr == -1 || dr == 7 || dc == -1 || dc == 7
                val onBorder = dr == 0 || dr == 6 || dc == 0 || dc == 6
                val inCenter = dr in 2..4 && dc in 2..4
                set(originRow + dr, originCol + dc, !separator && (onBorder || inCenter))
            }
        }
    }

    private fun drawAlignment(set: (Int, Int, Boolean) -> Unit, centerRow: Int, centerCol: Int) {
        for (dr in -2..2) {
            for (dc in -2..2) {
                val onBorder = dr == -2 || dr == 2 || dc == -2 || dc == 2
                val isCenter = dr == 0 && dc == 0
                set(centerRow + dr, centerCol + dc, onBorder || isCenter)
            }
        }
    }

    private fun drawFormat(set: (Int, Int, Boolean) -> Unit, bits: Int) {
        fun bit(i: Int): Boolean = ((bits ushr i) and 1) != 0
        for (i in 0..5) set(8, i, bit(i))
        set(8, 7, bit(6))
        set(8, 8, bit(7))
        set(7, 8, bit(8))
        for (i in 9..14) set(14 - i, 8, bit(i))
        for (i in 0..6) set(SIZE - 1 - i, 8, bit(i))
        for (i in 7..14) set(8, SIZE - 15 + i, bit(i))
        set(SIZE - 8, 8, true) // módulo escuro
    }

    internal fun formatBits(): Int {
        // 5 bits de dados: EC M (00) << 3 | máscara 0 = 0. BCH com 0x537, máscara 0x5412.
        val data = 0
        var rem = data
        repeat(10) { rem = (rem shl 1) xor ((rem ushr 9) * 0x537) }
        return ((data shl 10) or rem) xor 0x5412
    }

    internal fun codewords(payload: String): List<Int> {
        val data = payload.toByteArray(Charsets.UTF_8)
        require(data.size <= MAX_PAYLOAD_BYTES) {
            "Payload QR excede ${MAX_PAYLOAD_BYTES} bytes (versão 4-M)"
        }

        val bits = mutableListOf<Boolean>()
        fun appendBits(value: Int, length: Int) {
            for (i in length - 1 downTo 0) bits += ((value ushr i) and 1) != 0
        }
        appendBits(0b0100, 4) // byte mode
        appendBits(data.size, 8)
        for (b in data) appendBits(b.toInt() and 0xFF, 8)
        val capacityBits = DATA_CODEWORDS * 8
        repeat(minOf(4, capacityBits - bits.size)) { bits += false }
        while (bits.size % 8 != 0) bits += false
        var pad = 0xEC
        while (bits.size < capacityBits) {
            appendBits(pad, 8)
            pad = if (pad == 0xEC) 0x11 else 0xEC
        }

        val dataWords = MutableList(DATA_CODEWORDS) { 0 }
        for (i in bits.indices) {
            if (bits[i]) dataWords[i ushr 3] = dataWords[i ushr 3] or (1 shl (7 - (i and 7)))
        }

        val generator = reedSolomonGenerator()
        val blocksData = (0 until BLOCKS).map { block ->
            dataWords.subList(block * DATA_PER_BLOCK, (block + 1) * DATA_PER_BLOCK)
        }
        val blocksEc = blocksData.map { reedSolomonRemainder(it, generator) }

        val interleaved = mutableListOf<Int>()
        for (i in 0 until DATA_PER_BLOCK) for (block in blocksData) interleaved += block[i]
        for (i in 0 until EC_PER_BLOCK) for (block in blocksEc) interleaved += block[i]
        return interleaved
    }

    private fun reedSolomonGenerator(): IntArray {
        val poly = IntArray(EC_PER_BLOCK + 1)
        poly[0] = 1
        var degree = 0
        for (i in 0 until EC_PER_BLOCK) {
            val root = expTable[i]
            for (j in degree downTo 0) {
                poly[j + 1] = poly[j + 1] xor gfMul(poly[j], root)
            }
            degree++
        }
        return poly
    }

    private fun reedSolomonRemainder(data: List<Int>, generator: IntArray): List<Int> {
        val result = IntArray(EC_PER_BLOCK)
        for (value in data) {
            val factor = (value xor result[0]) and 0xFF
            for (i in 0 until EC_PER_BLOCK - 1) result[i] = result[i + 1]
            result[EC_PER_BLOCK - 1] = 0
            if (factor != 0) {
                for (i in 0 until EC_PER_BLOCK) {
                    result[i] = result[i] xor gfMul(generator[i + 1], factor)
                }
            }
        }
        return result.toList()
    }

    private fun gfMul(a: Int, b: Int): Int =
        if (a == 0 || b == 0) 0 else expTable[logTable[a] + logTable[b]]
}
