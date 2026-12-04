package com.televault.crypto

/**
 * Constantes criptográficas — idênticas a `src/crypto/constants.ts` e
 * `src/compressed-index.ts` do desktop. Alterar qualquer valor quebra a
 * interoperabilidade Windows <-> Android.
 */
internal object CryptoConstants {
    const val ENC_BLOCK_SIZE = 1024 * 1024
    const val IV_SIZE = 12
    const val TAG_SIZE = 16
    const val OVERHEAD = IV_SIZE + TAG_SIZE
    const val PLAIN_BLOCK_SIZE = ENC_BLOCK_SIZE - OVERHEAD

    const val KEY_SIZE = 32
    const val SALT_SIZE = 32

    val INDEX_MAGIC = "TVLT1".toByteArray(Charsets.US_ASCII)
    const val INDEX_HEADER_MIN = 5 + SALT_SIZE + IV_SIZE + TAG_SIZE
    val INDEX_HKDF_INFO = "televault:index:v1".toByteArray(Charsets.UTF_8)
    val KEYCHECK_PLAINTEXT = "televault:keycheck:v1".toByteArray(Charsets.UTF_8)
    val KEYCHECK_AAD = "televault:keycheck".toByteArray(Charsets.UTF_8)
    val KEYEXPORT_AAD = "televault:keyexport:v1".toByteArray(Charsets.UTF_8)

    const val VAULT_KEY_FORMAT = "TVKEY1"
    const val MAX_KEY_PAYLOAD_BYTES = 1048576

    val COMPRESSED_INDEX_MAGIC = "TVLZ1".toByteArray(Charsets.US_ASCII)
    const val COMPRESSED_INDEX_VERSION = 1
    const val COMPRESSED_INDEX_HEADER = 6

    const val DEFAULT_SCRYPT_N = 32768
    const val DEFAULT_SCRYPT_R = 8
    const val DEFAULT_SCRYPT_P = 1
}
