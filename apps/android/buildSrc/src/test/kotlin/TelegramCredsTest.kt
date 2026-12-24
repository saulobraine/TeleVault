import org.junit.Assert.assertEquals
import org.junit.Test

/** M4 (review): o escape do buildConfigField é contrato — testado de verdade. */
class TelegramCredsTest {

    @Test
    fun `valor simples passa intacto`() {
        assertEquals("abcdef1234567890", TelegramCreds.escapeForBuildConfigLiteral("abcdef1234567890"))
    }

    @Test
    fun `aspas e barra invertida sao escapadas`() {
        assertEquals("ab\\\"cd\\\\ef", TelegramCreds.escapeForBuildConfigLiteral("ab\"cd\\ef"))
    }

    @Test
    fun `controle vira escape java`() {
        assertEquals("a\\nb\\rc\\td", TelegramCreds.escapeForBuildConfigLiteral("a\nb\rc\td"))
        assertEquals("x\\u0000y", TelegramCreds.escapeForBuildConfigLiteral("x\u0000y"))
        assertEquals("x\\u001fy", TelegramCreds.escapeForBuildConfigLiteral("x\u001fy"))
        assertEquals("x\\u007fy", TelegramCreds.escapeForBuildConfigLiteral("x\u007fy"))
    }

    @Test
    fun `api id invalido vira zero`() {
        assertEquals(0, TelegramCreds.resolveApiId(null))
        assertEquals(0, TelegramCreds.resolveApiId(""))
        assertEquals(0, TelegramCreds.resolveApiId("abc"))
        assertEquals(0, TelegramCreds.resolveApiId("-5"))
        assertEquals(0, TelegramCreds.resolveApiId("0"))
        assertEquals(123456, TelegramCreds.resolveApiId(" 123456 "))
    }

    @Test
    fun `precedencia ignora vazios`() {
        assertEquals("-P", TelegramCreds.firstNonBlank("-P", "env", "file"))
        assertEquals("env", TelegramCreds.firstNonBlank(null, "  ", "env", "file"))
        assertEquals("", TelegramCreds.firstNonBlank(null, "", "  "))
    }
}
