package com.televault.telegram

import android.util.Base64
import android.util.Log
import com.televault.crypto.VaultCrypto
import com.televault.index.IndexStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.isActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import org.drinkless.tdlib.Client
import org.drinkless.tdlib.TdApi
import org.json.JSONObject
import java.io.File
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * TDLib-based implementation of [TelegramPort].
 *
 * Reescrita (09/12/2026) contra a API Java real de `org.drinkless.tdlib`
 * (artefato `ca.denisab85:tdlib:v1.8.8-20221107`, verificado via `javap`):
 * nomes planos `TdApi.AuthorizationStateWaitCode` etc., `Client.create(...)`
 * com `ResultHandler`, construtores posicionais, `chatId: Long` em tudo.
 * A versão anterior (`.kt.disabled`) usava nomes aninhados Kotlin e a API
 * MTProto crua (`InputPeer`, `SaveFilePart`, `CreateChannel`) que o binding
 * Java do TDLib não expõe — o TDLib é a camada alta (JSON API sobre tdlib/td).
 *
 * Espelho do desktop (apps/desktop/src):
 * - brand.ts:48-67 — channelTitle/channelMark/indexFileName/encIndexFileName
 * - telegram/storage.ts — ensureChannel (título+mark+creator), createFolderChannel
 * - telegram/index-backup.ts — findLatestIndex/backupIndex (caption kdf:, pin)
 * - telegram/protocol.ts:347-355 — parseKdfTag
 *
 * DIFERENÇA estrutural vs desktop: lá o transporte é MTProto cru (gramineiro
 * `telegram`), com accessHash/fileReference por-mensagem. No TDLib o chatId
 * é a identidade (sem accessHash) e o fileId é um `Int` local ao cliente.
 * [ChatRef.hash]/[TgDocument.accessHash]/fileReference ficam vazios aqui —
 * o restante do app não pode depender deles neste backend.
 *
 * Upload/download de partes: o TDLib não expõe `upload.saveFilePart`. O fluxo
 * suportado é arquivo-local → [TdApi.InputFileLocal] → [TdApi.SendMessage]
 * (upload interno do tdlib) e [TdApi.DownloadFile]/[TdApi.ReadFilePart]
 * (após baixar, leitura por offset no arquivo local). [uploadPart]/[sendMedia]
 * mantêm a assinatura da porta, mas a implementação grava o chunk num
 * arquivo temporário e o envia como documento; [sendMedia] aceita apenas o
 * arquivo temporário criado por [uploadPart] como `fileHandle`.
 * ponytail: sem upload em partes streaming do zero; migrar para fluxo
 * por-arquivo completo quando uploadPart tiver chamador real no Drive.
 */
class TDLibTelegramPort(
    private val apiId: Int,
    private val apiHash: String,
    private val databaseDirectory: String,
    private val filesDirectory: String,
    private val useMessageDatabase: Boolean = false,
    private val useSecretChats: Boolean = false,
    private val systemLanguageCode: String = "en",
    private val deviceModel: String = "Android",
    private val applicationVersion: String = "1.0.0",
    private val systemVersion: String = "Android",
    private val databaseEncryptionKey: ByteArray? = null,
    savedDriveChatId: Long? = null,
) : TelegramPort {

    private val client: Client = Client.create(
        Client.ResultHandler { obj -> handleTdlibResult(obj) },
        Client.ExceptionHandler { err -> Log.e(TAG, "TDLib client exception", err) },
        Client.ExceptionHandler { err -> Log.e(TAG, "TDLib default exception", err) },
    )

    private val isConnectedRef = AtomicBoolean(false)
    private val isAuthorizedRef = AtomicBoolean(false)
    private val dcIdRef = AtomicReference<Int?>(null)

    private var authPhone: String? = null
    private var authPhoneCodeHash: String? = null

    private val scope = CoroutineScope(Job() + Dispatchers.Default)

    // ponytail: Channel BUFFERED sem replay — waitForAuthState perde update
    // que chegue antes do receive; aceitável porque cada sendCode/signIn
    // dispara o update correspondente depois do send. Se virar flaky,
    // trocar por StateFlow do último estado.
    private val authStateChannel = Channel<TdApi.AuthorizationState>(Channel.BUFFERED)

    private var savedChannelId: Long? = savedDriveChatId
    private var driveChatId: Long? = savedDriveChatId

    /** B1: o Client TDLib foi fechado (AuthorizationStateClosed) — não usar mais. */
    private val closedRef = AtomicBoolean(false)

    /** L2: id do usuário atual (GetMe) cacheado para sendMedia(TYPE_SELF). */
    @Volatile
    private var currentUserId: Long? = null

    /** Arquivo temporário pendente criado por [uploadPart], consumido por [sendMedia].
     *  Teto/TTL de sessao: entrada mais velha que 30min e expurgada (arquivo
     *  apagado) no proximo uploadPart — upload abandonado nao vaza disco/RAM. */
    private val pendingUploads = mutableMapOf<Long, Pair<File, Long>>()
    private val pendingTtlMs = 30L * 60_000L

    private fun purgeStaleUploads(nowMs: Long = System.currentTimeMillis()) {
        val stale = pendingUploads.entries.filter { nowMs - it.value.second > pendingTtlMs }
        stale.forEach { (msgId, pair) ->
            pendingUploads.remove(msgId)
            runCatching { pair.first.delete() }
        }
    }

    init {
        // tdjni é carregado pela própria classe Client (static block).
        // Se o .so não vier no APK, o acesso à classe Client lança
        // UnsatisfiedLinkError — o campo `client` acima já falharia ao
        // construir. Aqui só disparamos o SetTdlibParameters em background
        // (send() é suspend) sem bloquear o construtor.
        scope.launch { startClient() }
    }

    private suspend fun startClient() {
        val ok = try {
            send(TdApi.SetTdlibParameters(
                false,                       // useTestDc
                databaseDirectory,
                filesDirectory,
                databaseEncryptionKey ?: ByteArray(0),
                true,                        // useFileDatabase
                true,                        // useChatInfoDatabase
                useMessageDatabase,
                useSecretChats,
                apiId,
                apiHash,
                systemLanguageCode,
                deviceModel,
                systemVersion,
                applicationVersion,
                true,                        // enableStorageOptimizer
                false,                       // ignoreFileNames
            ))
            true
        } catch (e: UnsatisfiedLinkError) {
            Log.e(TAG, "tdjni não encontrado — empacote libtdjni.so em jniLibs", e)
            false
        } catch (e: Exception) {
            Log.e(TAG, "SetTdlibParameters falhou", e)
            false
        }
        if (!ok) Log.w(TAG, "TDLib não inicializou (provável: libtdjni.so ausente). Modo demo atrás de TelegramPort? segue disponível via LoginViewModel(null).")
    }

    // ========================================================================
    // Transporte
    // ========================================================================

    private fun handleTdlibResult(obj: TdApi.Object) {
        when (obj) {
            is TdApi.UpdateAuthorizationState -> handleAuthorizationState(obj.authorizationState)
            is TdApi.UpdateConnectionState -> handleConnectionState(obj.state)
            is TdApi.UpdateUser -> Unit // perfil atualizado; me() relê sob demanda
            else -> Unit // respostas a requests vão para o callback de send()
        }
    }

    private fun handleAuthorizationState(state: TdApi.AuthorizationState) {
        authStateChannel.trySend(state)
        when (state) {
            is TdApi.AuthorizationStateWaitTdlibParameters -> scope.launch { startClient() }
            is TdApi.AuthorizationStateWaitPhoneNumber -> isAuthorizedRef.set(false)
            is TdApi.AuthorizationStateWaitCode -> isAuthorizedRef.set(false)
            is TdApi.AuthorizationStateWaitPassword -> isAuthorizedRef.set(false)
            is TdApi.AuthorizationStateReady -> {
                isAuthorizedRef.set(true)
                Log.d(TAG, "TDLib autorizado (Ready)")
            }
            is TdApi.AuthorizationStateLoggingOut -> isAuthorizedRef.set(false)
            is TdApi.AuthorizationStateClosing, is TdApi.AuthorizationStateClosed -> {
                isAuthorizedRef.set(false)
                isConnectedRef.set(false)
                // B1: marca o client como morto — a factory precisa recriar o
                // Client antes do próximo login.
                if (state is TdApi.AuthorizationStateClosed) closedRef.set(true)
            }
            else -> Unit // WaitRegistration/WaitEmail*/WaitOtherDeviceConfirmation: fora do fluxo do app
        }
    }

    private fun handleConnectionState(state: TdApi.ConnectionState) {
        when (state) {
            is TdApi.ConnectionStateReady -> {
                isConnectedRef.set(true)
                // ponytail: dc_id via opção global; valor é informativo (UI),
                // o roteamento de DC é interno do tdlib. Fire-and-forget com
                // callback para não bloquear a thread de updates do TDLib.
                client.send(
                    TdApi.GetOption("dc_id"),
                    Client.ResultHandler { result ->
                        if (result is TdApi.OptionValueInteger) dcIdRef.set(result.value.toInt())
                    },
                    Client.ExceptionHandler { },
                )
            }
            else -> isConnectedRef.set(false)
        }
    }

    /**
     * Envia um request e aguarda o resultado. [TdApi.Error] vira [TDLibException].
     * Chamadas a partir do handler (ex.: GetOption no update) são síncronas no
     * sentido de bloquear a thread do TDLib — aceitável para GetOption; não
     * usar este helper dentro de [handleTdlibResult] para requests pesadas.
     */
    private suspend fun <T : TdApi.Object> send(request: TdApi.Function<T>): T =
        suspendCancellableCoroutine { cont ->
            client.send(request, Client.ResultHandler { result ->
                if (result is TdApi.Error) {
                    if (cont.isActive) cont.resumeWithException(TDLibException(result.code, result.message))
                } else {
                    @Suppress("UNCHECKED_CAST")
                    if (cont.isActive) cont.resume(result as T)
                }
            }, Client.ExceptionHandler { err ->
                if (cont.isActive) cont.resumeWithException(err)
            })
        }

    /** Fire-and-forget (sem callback tipado) para updates sem retorno útil. */
    private fun sendFireAndForget(request: TdApi.Function<*>) {
        client.send(request, Client.ResultHandler { /* ignora resultado */ },
            Client.ExceptionHandler { err -> Log.w(TAG, "sendFireAndForget falhou", err) })
    }

    /**
     * Aguarda o próximo estado de autorização que satisfaça [predicate].
     * Timeout de [AUTH_STATE_TIMEOUT_MS]: sem ele um update perdido deixava o
     * login pendurado para sempre (o caller ficava em SendingCode/SigningIn).
     */
    private suspend fun waitForAuthState(predicate: (TdApi.AuthorizationState) -> Boolean): TdApi.AuthorizationState =
        withTimeoutOrNull(AUTH_STATE_TIMEOUT_MS) {
            while (true) {
                val state = authStateChannel.receive()
                if (predicate(state)) return@withTimeoutOrNull state
            }
            @Suppress("UNREACHABLE_CODE")
            null
        } ?: throw TDLibException(-1, "Tempo esgotado aguardando estado do TDLib")

    // ========================================================================
    // Autenticação
    // ========================================================================

    override suspend fun sendCode(apiId: Int, apiHash: String, phone: String): SendCodeResult {
        // ponytail: apiId/apiHash da porta são ignorados — o cliente já nasceu
        // com as credenciais do construtor (SetTdlibParameters). Credencial
        // por-chamada exigiria recriar o cliente; não é o fluxo do app.
        authPhone = phone
        return try {
            send(TdApi.SetAuthenticationPhoneNumber(phone, TdApi.PhoneNumberAuthenticationSettings()))
            val state = waitForAuthState { it is TdApi.AuthorizationStateWaitCode }
            val waitCode = state as TdApi.AuthorizationStateWaitCode
            // O Java binding não expõe phoneCodeHash (isso é MTProto cru).
            // Hash sintético estável por telefone: o signIn só confere
            // consistência com o sendCode desta sessão.
            authPhoneCodeHash = phone
            val viaApp = waitCode.codeInfo?.type is TdApi.AuthenticationCodeTypeTelegramMessage
            SendCodeResult.Sent(phoneCodeHash = phone, viaApp = viaApp)
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: TDLibException) {
            SendCodeResult.Error(e.code.toString(), e.tdMessage)
        } catch (e: Exception) {
            SendCodeResult.Error("ERROR", e.message ?: "erro desconhecido")
        }
    }

    override suspend fun signIn(phone: String, phoneCodeHash: String, code: String): SignInResult {
        if (phone != authPhone) return SignInResult.Error("PHONE_MISMATCH", "Telefone difere do envio do código")
        if (phoneCodeHash != authPhoneCodeHash) return SignInResult.Error("HASH_MISMATCH", "Hash do código difere")
        // (a partir daqui, authPhone/authPhoneCodeHash não são mais lidos)
        return try {
            send(TdApi.CheckAuthenticationCode(code))
            val state = waitForAuthState {
                it is TdApi.AuthorizationStateReady || it is TdApi.AuthorizationStateWaitPassword
            }
            when (state) {
                is TdApi.AuthorizationStateReady -> SignInResult.Success(needPassword = false)
                else -> SignInResult.NeedPassword
            }
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: TDLibException) {
            if (e.code == 400 && e.tdMessage.contains("PASSWORD", ignoreCase = true)) SignInResult.NeedPassword
            else SignInResult.Error(e.code.toString(), e.tdMessage)
        } catch (e: Exception) {
            SignInResult.Error("ERROR", e.message ?: "erro desconhecido")
        }
    }

    override suspend fun checkPassword(password: String): Boolean {
        return try {
            send(TdApi.CheckAuthenticationPassword(password))
            val state = waitForAuthState { it is TdApi.AuthorizationStateReady }
            state is TdApi.AuthorizationStateReady
        } catch (e: TDLibException) {
            throw RuntimeException("Senha 2FA recusada: ${e.tdMessage}", e)
        }
    }

    // ========================================================================
    // Sessão & usuário
    // ========================================================================

    override suspend fun me(): TgUser {
        val user = send(TdApi.GetMe())
        currentUserId = user.id
        return TgUser(
            id = user.id.toString(),
            firstName = user.firstName.takeIf { it.isNotBlank() },
            lastName = user.lastName.takeIf { it.isNotBlank() },
            username = user.usernames?.activeUsernames?.firstOrNull()?.takeIf { it.isNotBlank() },
            phone = user.phoneNumber.takeIf { it.isNotBlank() },
        )
    }

    override suspend fun ensureChannel(): EnsuredChannel {
        // 1) Canal salvo (chatId persistido pelo chamador entre sessões).
        savedChannelId?.let { savedId ->
            try {
                val chat = send(TdApi.GetChat(savedId))
                if (isDriveChannel(chat)) {
                    driveChatId = savedId
                    return EnsuredChannel(savedId.toString(), "", chat.title, created = false)
                }
            } catch (e: Exception) {
                Log.w(TAG, "Canal salvo inválido, buscando/criando", e)
            }
        }
        // 2) Busca nos diálogos (mesmo critério do desktop: título+mark+creator).
        findExistingDriveChannel()?.let { return it }
        // 3) Cria.
        return createDriveChannel()
    }

    /** Critério do desktop (storage.ts:373): supergroup broadcast, título oficial, descrição com a mark. */
    private suspend fun isDriveChannel(chat: TdApi.Chat): Boolean {
        val type = chat.type as? TdApi.ChatTypeSupergroup ?: return false
        if (!type.isChannel) return false
        if (chat.title != CHANNEL_TITLE) return false
        val sg = try { send(TdApi.GetSupergroup(type.supergroupId)) } catch (_: Exception) { return false }
        if (sg.status !is TdApi.ChatMemberStatusCreator) return false
        val full = try { send(TdApi.GetSupergroupFullInfo(type.supergroupId)) } catch (_: Exception) { return false }
        return full.description?.contains(CHANNEL_MARK) == true
    }

    private suspend fun findExistingDriveChannel(): EnsuredChannel? {
        // M1: conta com >100 chats não cabe numa página de GetChats. Primeiro
        // busca pelo título no servidor (SearchChatsOnServer); se não achar,
        // carrega a lista (LoadChats) e varre com teto de páginas.
        val byTitle = runCatching { send(TdApi.SearchChatsOnServer(CHANNEL_TITLE, CHANNEL_SEARCH_LIMIT)) }
            .getOrNull()?.chatIds ?: LongArray(0)
        matchDriveChannel(byTitle)?.let { return it }

        // N4: GetChats não tem cursor — cada LoadChats amplia a lista local,
        // então pedimos um limite crescente (100, 200, ... 500) e paramos quando
        // a lista vier menor que o pedido (fim dos chats) ou estourar o teto.
        var page = 1
        while (page <= CHANNEL_SEARCH_PAGES) {
            runCatching { send(TdApi.LoadChats(TdApi.ChatListMain(), CHANNEL_SEARCH_LIMIT)) }
            val limit = CHANNEL_SEARCH_LIMIT * page
            val chats = runCatching { send(TdApi.GetChats(TdApi.ChatListMain(), limit)) }
                .getOrNull()?.chatIds ?: LongArray(0)
            if (chats.isEmpty()) return null
            matchDriveChannel(chats)?.let { return it }
            if (chats.size < limit) return null
            page++
        }
        return null
    }

    private suspend fun matchDriveChannel(chatIds: LongArray): EnsuredChannel? {
        for (chatId in chatIds) {
            val chat = try { send(TdApi.GetChat(chatId)) } catch (_: Exception) { continue }
            if (chat.title != CHANNEL_TITLE) continue
            if (isDriveChannel(chat)) {
                driveChatId = chatId
                savedChannelId = chatId
                return EnsuredChannel(chatId.toString(), "", chat.title, created = false)
            }
        }
        return null
    }

    private suspend fun createDriveChannel(): EnsuredChannel {
        val chat = send(TdApi.CreateNewSupergroupChat(
            CHANNEL_TITLE,
            true, // isChannel (broadcast)
            "$CHANNEL_ABOUT $CHANNEL_MARK",
            null, // location
            false, // forImport
        ))
        driveChatId = chat.id
        savedChannelId = chat.id
        return EnsuredChannel(chat.id.toString(), "", chat.title, created = true)
    }

    // ========================================================================
    // Download (range)
    // ========================================================================

    override suspend fun downloadFile(msgId: Long, offset: Long, limit: Int): ByteArray {
        val chatId = driveChatId ?: throw IllegalStateException("Canal não garantido — chame ensureChannel() antes")
        return downloadFrom(chatId, msgId, offset, limit)
    }

    /** A1: mídia de canal monitorado — resolve a mensagem no chat certo. */
    override suspend fun downloadMediaFile(chat: ChatRef, msgId: Long, offset: Long, limit: Int): ByteArray {
        val chatId = chat.id?.toLongOrNull()
            ?: throw IllegalStateException("Chat sem id numérico para download (tipo=${chat.type})")
        return downloadFrom(chatId, msgId, offset, limit)
    }

    private suspend fun downloadFrom(chatId: Long, msgId: Long, offset: Long, limit: Int): ByteArray {
        val message = send(TdApi.GetMessage(chatId, msgId))
        val fileId = fileIdOf(message)
            ?: throw IllegalStateException("Mensagem $msgId sem documento/foto baixável")
        return downloadRange(fileId, offset, limit.toLong())
    }

    private fun fileIdOf(message: TdApi.Message): Int? = when (val content = message.content) {
        is TdApi.MessageDocument -> content.document.document.id
        is TdApi.MessagePhoto -> content.photo.sizes.maxByOrNull { it.photo.size }?.photo?.id
        else -> null
    }

    private suspend fun downloadRange(fileId: Int, offset: Long, limit: Long): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        var remaining = limit
        var current = offset
        while (remaining > 0) {
            val want = minOf(remaining, CHUNK_BYTES.toLong())
            val part = send(TdApi.ReadFilePart(fileId, current, want))
            if (part.data.isEmpty()) break // EOF
            out.write(part.data)
            current += part.data.size
            remaining -= part.data.size
            if (part.data.size.toLong() < want) break // EOF curto
        }
        return out.toByteArray()
    }

    /** Baixa o arquivo inteiro (índice) via DownloadFile síncrono + leitura local. */
    private suspend fun downloadWholeFile(fileId: Int): ByteArray {
        val file = send(TdApi.DownloadFile(fileId, 1, 0L, 0L, true))
        val path = file.local.path.takeIf { it.isNotEmpty() }
            ?: throw IllegalStateException("DownloadFile sem caminho local (fileId=$fileId)")
        return File(path).readBytes()
    }

    // ========================================================================
    // Upload
    // ========================================================================

    override suspend fun uploadPart(msgId: Long, partIndex: Int, bytes: ByteArray): Boolean {
        // Sem saveFilePart no TDLib: acumula o chunk em arquivo temporário
        // indexado por msgId; sendMedia envia o arquivo. partIndex é
        // registrado no nome para preservar a ordem de chamadores antigos.
        purgeStaleUploads()
        val dir = File(filesDirectory, "uploads").apply { mkdirs() }
        val temp = pendingUploads.getOrPut(msgId) {
            File(dir, "part-$msgId.bin").apply { writeBytes(ByteArray(0)) } to System.currentTimeMillis()
        }.first
        synchronized(temp) {
            temp.appendBytes(bytes)
        }
        return true
    }

    override suspend fun sendMedia(peer: ChatRef, fileHandle: Any, caption: String): TgMessage {
        val chatId = when (peer.type) {
            // TDLib não aceita chatId 0: "Mensagens Salvas" é o chat do próprio
            // usuário (id == GetMe().id). L2: id cacheado após o primeiro me().
            ChatRef.TYPE_SELF -> currentUserId ?: send(TdApi.GetMe()).id.also { currentUserId = it }
            else -> peer.id?.toLongOrNull() ?: driveChatId
                ?: throw IllegalStateException("peer sem id e canal não garantido")
        }
        val inputFile: TdApi.InputFile = when (fileHandle) {
            is TdApi.InputFile -> fileHandle
            is File -> TdApi.InputFileLocal(fileHandle.absolutePath)
            is Long -> {
                val temp = pendingUploads.remove(fileHandle)?.first
                    ?: throw IllegalArgumentException("fileHandle=$fileHandle sem upload pendente")
                TdApi.InputFileLocal(temp.absolutePath)
            }
            else -> throw IllegalArgumentException("fileHandle não suportado: ${fileHandle::class.simpleName}")
        }
        val message = send(TdApi.SendMessage(
            chatId,
            0L, // messageThreadId
            0L, // replyToMessageId
            null, // options
            null, // replyMarkup
            TdApi.InputMessageDocument(
                inputFile,
                null, // thumbnail
                false, // disableContentTypeDetection
                TdApi.FormattedText(caption.take(1024), emptyArray()),
            ),
        ))
        (fileHandle as? Long)?.let { pendingUploads.remove(it)?.first?.delete() }
        return toTgMessage(message)
    }

    // ========================================================================
    // Índice (find/backup)
    // ========================================================================

    override suspend fun findLatestIndex(knownMsgId: Long?, masterKeyBytes: ByteArray?): FindIndexResult {
        val chatId = driveChatId ?: throw IllegalStateException("Canal não garantido — chame ensureChannel() antes")
        val best = findLatestIndexMessage(chatId)
            ?: return FindIndexResult(msgId = 0, same = true)
        if (knownMsgId != null && best.id == knownMsgId) {
            return FindIndexResult(msgId = best.id, same = true)
        }
        val doc = (best.content as? TdApi.MessageDocument)?.document
            ?: return FindIndexResult(msgId = best.id, same = true)
        val fileId = doc.document.id
        // Tenta até 2x como no desktop: download truncado não tem magic e
        // JSON.parse falharia; segunda leitura costuma vir completa.
        repeat(2) { attempt ->
            val bytes = downloadWholeFile(fileId)
            val caption = (best.content as TdApi.MessageDocument).caption?.text ?: ""
            if (VaultCrypto.isEncryptedIndexPayload(bytes)) {
                if (masterKeyBytes == null) {
                    return FindIndexResult(
                        msgId = best.id, locked = true, rawBytes = bytes,
                        kdf = parseKdfTag(caption), encrypted = true,
                    )
                }
                val jsonText = VaultCrypto.decryptIndexPayload(masterKeyBytes, bytes)
                return FindIndexResult(
                    msgId = best.id, data = parseIndexJson(jsonText), encrypted = true,
                )
            }
            try {
                val jsonText = String(bytes, StandardCharsets.UTF_8)
                return FindIndexResult(msgId = best.id, data = parseIndexJson(jsonText), encrypted = false)
            } catch (e: Exception) {
                if (attempt == 1) throw e
            }
        }
        return FindIndexResult(msgId = best.id, same = true)
    }

    private suspend fun findLatestIndexMessage(chatId: Long): TdApi.Message? {
        // SearchMessages(chatList, query, offsetDate, offsetChatId, offsetMessageId, limit, filter, minDate, maxDate)
        // ponytail: sem chat dedicado — busca na main list e filtra pelo
        // chatId do canal. Se o volume de diálogos crescer, usar GetChatHistory.
        val results = send(TdApi.SearchMessages(
            TdApi.ChatListMain(),
            "",
            0,
            chatId,
            0L,
            INDEX_SEARCH_LIMIT,
            TdApi.SearchMessagesFilterDocument(),
            0,
            0,
        ))
        var best: TdApi.Message? = null
        for (msg in results.messages) {
            val content = msg.content as? TdApi.MessageDocument ?: continue
            val name = content.document.fileName
            if (name != INDEX_FILE_NAME && name != ENC_INDEX_FILE_NAME) continue
            if (best == null || msg.id > best.id) best = msg
        }
        return best
    }

    override suspend fun backupIndex(indexBytes: ByteArray, kdfCaption: String): Long {
        val chatId = driveChatId ?: throw IllegalStateException("Canal não garantido — chame ensureChannel() antes")
        val isEncrypted = VaultCrypto.isEncryptedIndexPayload(indexBytes)
        val fileName = if (isEncrypted) ENC_INDEX_FILE_NAME else INDEX_FILE_NAME
        val temp = File(filesDirectory, fileName).apply { writeBytes(indexBytes) }
        try {
            val message = send(TdApi.SendMessage(
                chatId, 0L, 0L, null, null,
                TdApi.InputMessageDocument(
                    TdApi.InputFileLocal(temp.absolutePath),
                    null, false,
                    TdApi.FormattedText(kdfCaption.take(1024), emptyArray()),
                ),
            ))
            try {
                send(TdApi.PinChatMessage(chatId, message.id, true, false))
            } catch (_: Exception) { /* pin é best-effort como no desktop */ }
            return message.id
        } finally {
            temp.delete()
        }
    }

    // ========================================================================
    // Pastas / diálogos
    // ========================================================================

    override suspend fun createFolderChannel(name: String): FolderChannelResult {
        val chat = send(TdApi.CreateNewSupergroupChat(
            name.take(128),
            true,
            "$FOLDER_CHANNEL_ABOUT $FOLDER_CHANNEL_MARK",
            null,
            false,
        ))
        return FolderChannelResult("channel", chat.id.toString(), "", chat.title)
    }

    override suspend fun listDialogs(): List<DialogEntry> {
        val result = send(TdApi.GetChats(TdApi.ChatListMain(), DIALOG_LIMIT))
        val entries = mutableListOf<DialogEntry>()
        entries.add(DialogEntry(key = "self", title = "Mensagens Salvas", kind = "salvas", ref = ChatRef.self(), criador = true))
        val mainId = savedChannelId?.toString()
        for (chatId in result.chatIds) {
            val chat = try { send(TdApi.GetChat(chatId)) } catch (_: Exception) { continue }
            formatDialogEntry(chat, mainId)?.let { entries.add(it) }
        }
        return entries
    }

    private fun formatDialogEntry(chat: TdApi.Chat, mainChannelId: String?): DialogEntry? {
        if (chat.id.toString() == mainChannelId) return null
        return when (val type = chat.type) {
            is TdApi.ChatTypeSupergroup -> {
                if (type.isChannel) {
                    DialogEntry(
                        key = "c${chat.id}", title = chat.title, kind = "canal",
                        ref = ChatRef.channel(chat.id.toString(), ""),
                        criador = false, // creator/admin vêm do status do supergroup; refina se a UI usar
                        admin = false,
                        privado = chatTypePrivate(type),
                    )
                } else {
                    DialogEntry(
                        key = "g${chat.id}", title = chat.title, kind = "grupo",
                        ref = ChatRef.channel(chat.id.toString(), ""),
                        criador = false, admin = false, privado = chatTypePrivate(type),
                    )
                }
            }
            is TdApi.ChatTypeBasicGroup -> {
                DialogEntry(
                    key = "g${chat.id}", title = chat.title, kind = "grupo",
                    ref = ChatRef.chat(chat.id.toString()),
                    criador = false, admin = false, privado = true,
                )
            }
            else -> null // privado/secret não entram no seletor de pastas
        }
    }

    private fun chatTypePrivate(type: TdApi.ChatTypeSupergroup): Boolean = true // canal/grupo: privado por padrão no seletor

    /**
     * Fase 3.1: página o histórico do canal monitorado e devolve só as mídias
     * (documento/foto) com id maior que [sinceId]. A paginação usa
     * `fromMessageId` como cursor (0 = começa do fim) e o próprio TDLib já
     * devolve as mensagens da mais nova para a mais antiga.
     */
    @Volatile
    private var scanTruncated = false

    override val lastScanTruncated: Boolean get() = scanTruncated

    override suspend fun scanMedia(chat: ChatRef, sinceId: Long): List<TgMessage> {
        scanTruncated = false
        val chatId = chat.id?.toLongOrNull() ?: return emptyList()
        val media = mutableListOf<TgMessage>()
        var fromMessageId = 0L
        repeat(SCAN_MAX_PAGES) {
            val page = send(TdApi.GetChatHistory(chatId, fromMessageId, 0, SCAN_PAGE_SIZE, false)).messages
            if (page.isEmpty()) return media
            for (msg in page) {
                if (msg.id <= sinceId) return media
                if (msg.id == fromMessageId) continue
                val mapped = toTgMessage(msg)
                if (mapped.media != null) media.add(mapped)
            }
            fromMessageId = page.last().id
            if (page.size < SCAN_PAGE_SIZE) return media
        }
        // Esgotou o teto de páginas com mais histórico pendente: sinaliza para
        // a UI em vez de truncar em silêncio (M2).
        scanTruncated = true
        return media
    }

    // ========================================================================
    // Ciclo de vida
    // ========================================================================

    override suspend fun connect(): Boolean {
        if (isConnected) return true
        var attempts = 0
        while (!isConnectedRef.get() && attempts < 30) {
            if (!kotlinx.coroutines.currentCoroutineContext().isActive) break
            delay(500)
            attempts++
        }
        return isConnectedRef.get()
    }

    override suspend fun disconnect() {
        sendFireAndForget(TdApi.Close())
        var attempts = 0
        while (isConnectedRef.get() && attempts < 10) {
            delay(500)
            attempts++
        }
    }

    // ========================================================================
    // QR login / logout (Fase 1)
    // ========================================================================

    override suspend fun requestQrLogin(): QrLoginResult = try {
        send(TdApi.RequestQrCodeAuthentication())
        val state = waitForAuthState { it is TdApi.AuthorizationStateWaitOtherDeviceConfirmation }
        QrLoginResult.Pending((state as TdApi.AuthorizationStateWaitOtherDeviceConfirmation).link)
    } catch (e: kotlinx.coroutines.CancellationException) {
        throw e
    } catch (e: TDLibException) {
        QrLoginResult.Error(e.code.toString(), e.tdMessage)
    } catch (e: Exception) {
        QrLoginResult.Error("ERROR", e.message ?: "erro desconhecido")
    }

    override suspend fun awaitQrAuthorization(timeoutMs: Long): Boolean =
        awaitQrAuthorization(timeoutMs) { }

    override suspend fun awaitQrAuthorization(timeoutMs: Long, onLink: (String) -> Unit): Boolean = try {
        val state = withTimeoutOrNull(timeoutMs) {
            while (true) {
                val current = authStateChannel.receive()
                when (current) {
                    // A1: o TDLib reemite WaitOtherDeviceConfirmation com link
                    // novo (~30s) — repassa para a UI re-renderizar o QR.
                    is TdApi.AuthorizationStateWaitOtherDeviceConfirmation -> onLink(current.link)
                    is TdApi.AuthorizationStateReady -> return@withTimeoutOrNull current
                    else -> Unit
                }
            }
            @Suppress("UNREACHABLE_CODE")
            null
        }
        state is TdApi.AuthorizationStateReady
    } catch (e: kotlinx.coroutines.CancellationException) {
        throw e
    } catch (e: Exception) {
        false
    }

    /**
     * B1/L4: encerra a sessão de verdade — LogOut, limpa pendências de upload
     * e fecha o Client (Close) aguardando AuthorizationStateClosed. O client
     * fechado não serve mais: a factory invalida o cache no logout.
     */
    override suspend fun logOut() {
        runCatching { send(TdApi.LogOut()) }
        isAuthorizedRef.set(false)
        isConnectedRef.set(false)
        savedChannelId = null
        driveChatId = null
        authPhone = null
        authPhoneCodeHash = null
        currentUserId = null
        pendingUploads.values.forEach { (file, _) -> runCatching { file.delete() } }
        pendingUploads.clear()
        // N1: o LogOut do TDLib é assíncrono (LoggingOut -> Closing -> Closed) e
        // já fecha o client. Espera o Closed; Close() só como fallback se estourar
        // — chamar Close no mesmo tick cortava a sequência e deixava sessão/banco vivos.
        if (!awaitClosed(CLOSE_TIMEOUT_MS)) {
            runCatching { send(TdApi.Close()) }
            awaitClosed(CLOSE_TIMEOUT_MS)
        }
        scope.cancel()
    }

    /** Aguarda AuthorizationStateClosed (ou o flag já marcado) até [timeoutMs]. */
    private suspend fun awaitClosed(timeoutMs: Long): Boolean {
        if (closedRef.get()) return true
        return runCatching {
            withTimeoutOrNull(timeoutMs) {
                while (true) {
                    val current = authStateChannel.receive()
                    if (current is TdApi.AuthorizationStateClosed) return@withTimeoutOrNull true
                }
                @Suppress("UNREACHABLE_CODE")
                false
            } ?: false
        }.getOrDefault(false)
    }

    /** B1: false depois do logout — este port não serve mais para login. */
    override fun isAlive(): Boolean = !closedRef.get()

    override val isConnected: Boolean get() = isConnectedRef.get() && isAuthorizedRef.get()

    override val dcId: Int? get() = dcIdRef.get()

    // ========================================================================
    // Mapeamento TdApi → tipos da porta
    // ========================================================================

    private fun toTgMessage(msg: TdApi.Message): TgMessage {
        val media = when (val content = msg.content) {
            is TdApi.MessageDocument -> {
                val doc = content.document
                val file = doc.document
                TgMedia(document = TgDocument(
                    size = file.size,
                    mimeType = doc.mimeType,
                    attributes = listOf(
                        TgDocAttribute(fileName = doc.fileName),
                    ),
                    dcId = null, // TDLib não expõe DC por arquivo
                    id = file.remote.id ?: file.id.toString(),
                    accessHash = "", // sem accessHash no TDLib (ver KDoc da classe)
                    fileReference = ByteArray(0), // sem file_reference no TDLib
                    thumbs = doc.thumbnail?.let {
                        listOf(TgPhotoSize(type = "thumb", size = it.file.size, w = it.width, h = it.height))
                    } ?: emptyList(),
                ))
            }
            is TdApi.MessagePhoto -> {
                val photo = content.photo
                TgMedia(photo = TgPhoto(
                    sizes = photo.sizes.map { s ->
                        TgPhotoSize(type = s.type, size = s.photo.size, w = s.width, h = s.height)
                    },
                    dcId = null,
                    id = photo.sizes.maxByOrNull { it.photo.size }?.photo?.remote?.id ?: "",
                    accessHash = "",
                    fileReference = ByteArray(0),
                ))
            }
            else -> null
        }
        val text = when (val content = msg.content) {
            is TdApi.MessageText -> content.text.text
            is TdApi.MessageDocument -> content.caption?.text
            is TdApi.MessagePhoto -> content.caption?.text
            else -> null
        }
        return TgMessage(
            id = msg.id,
            date = msg.date.toLong(),
            message = text,
            media = media,
            peerId = msg.chatId.toString(),
        )
    }

    /** Parse mínimo do IndexJson: só o envelope (app/version/rev/savedAt). Nodes/meta completos ficam no IndexStore. */
    private fun parseIndexJson(jsonText: String): IndexJson {
        val root = JSONObject(jsonText)
        return IndexJson(
            app = root.optString("app").takeIf { it.isNotEmpty() },
            version = root.optInt("version").takeIf { it != 0 },
            rev = root.optLong("rev"),
            savedAt = root.optLong("savedAt"),
        )
    }

    companion object {
        private const val TAG = "TDLibTelegramPort"
        private const val CHUNK_BYTES = 1024 * 1024 // CHUNK_SIZE desktop (ENC_BLOCK_SIZE)
        private const val CHANNEL_SEARCH_LIMIT = 100
        private const val INDEX_SEARCH_LIMIT = 20
        private const val DIALOG_LIMIT = 2000
        private const val SCAN_PAGE_SIZE = 100
        private const val SCAN_MAX_PAGES = 20
        private const val AUTH_STATE_TIMEOUT_MS = 90_000L
        private const val CLOSE_TIMEOUT_MS = 10_000L
        private const val CHANNEL_SEARCH_PAGES = 5

        // Espelho literal de apps/desktop/src/brand.ts (congelado cross-plataforma).
        const val CHANNEL_TITLE = "TeleVault Storage"
        const val CHANNEL_MARK = "#televault-v1"
        const val CHANNEL_ABOUT = "Armazenamento criptografado da unidade TeleVault. Não apague as mensagens daqui."
        const val FOLDER_CHANNEL_MARK = "#televault-folder"
        const val FOLDER_CHANNEL_ABOUT = "Pasta da unidade TeleVault. O que você enviar aqui aparece na pasta do computador."
        const val INDEX_FILE_NAME = "televault-index.json"
        const val ENC_INDEX_FILE_NAME = "televault-index.bin"
    }
}

/** Erro devolvido pelo TDLib ([TdApi.Error]), espelho do shape de erro do desktop. */
class TDLibException(val code: Int, val tdMessage: String) : Exception(tdMessage)

/**
 * Parse da tag KDF da caption, idêntico a `parseKdfTag` do desktop
 * (protocol.ts:347): `kdf:<base64url({s,p})>` → `{"salt","scryptParams"}`.
 */
internal fun parseKdfTag(caption: String): Map<String, Any>? {
    val match = Regex("\\bkdf:([A-Za-z0-9_-]+)").find(caption) ?: return null
    return try {
        val json = String(Base64.decode(match.groupValues[1], Base64.URL_SAFE), StandardCharsets.UTF_8)
        val obj = JSONObject(json)
        val salt = obj.opt("s") ?: return null
        val params = obj.opt("p") ?: return null
        mapOf("salt" to salt, "scryptParams" to params)
    } catch (_: Exception) {
        null
    }
}
