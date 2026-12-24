package com.televault.ui.settings

/**
 * S8/P2 (Sentinel): a partir do Android 13 (API 33) `POST_NOTIFICATIONS` é
 * permissão de runtime — declarar no manifest não basta. Sem o pedido, uma
 * instalação nova fica com `POST_NOTIFICATION=ignore` e a notificação do
 * sync em segundo plano não aparece.
 *
 * Regra pura (testável em JVM): só pede em API 33+ quando ainda não concedida.
 * O worker não depende da permissão: negada, o sync roda igual (o foreground
 * service continua e a notificação é apenas suprimida pelo SO).
 */
object NotificationPermission {
    const val REQUEST_SDK = 33

    fun shouldRequest(sdkInt: Int, granted: Boolean): Boolean = sdkInt >= REQUEST_SDK && !granted
}
