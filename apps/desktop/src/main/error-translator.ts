'use strict';
// Translates internal error codes to user-friendly messages.
export function translateError(err: unknown): string {
  const e = err as { code?: string; message?: string };
  const code = e?.code;
  const msg = e?.message || String(err);

  switch (code) {
    case 'ENOENT':
      return 'Arquivo ou pasta não encontrado.';
    case 'EEXIST':
      return 'Já existe um arquivo ou pasta com esse nome.';
    case 'EISDIR':
      return 'O caminho informado é uma pasta, não um arquivo.';
    case 'ENOTDIR':
      return 'A pasta pai não existe.';
    case 'EPERM':
    case 'EACCES':
      return 'Permissão negada.';
    case 'ELOCKED':
      return 'O cofre está bloqueado. Desbloqueie para continuar.';
    case 'ECONNABORTED':
      return 'Operação cancelada.';
    case 'ENOSPC':
      return 'Espaço em disco insuficiente.';
    case 'EINVAL':
      return 'Parâmetro inválido.';
    default:
      if (/FLOOD|420/i.test(msg)) return 'Limite de taxa do Telegram atingido. Aguarde e tente novamente.';
      if (/AUTH_KEY|SESSION|UNAUTHORIZED/i.test(msg)) return 'Sessão expirada. Entre novamente no Telegram.';
      if (/NETWORK|TIMEOUT|ECONNREFUSED|ENOTFOUND/i.test(msg)) return 'Sem conexão com o servidor. Verifique sua internet.';
      return msg || 'Erro desconhecido.';
  }
}