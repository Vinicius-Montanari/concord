/**
 * Tela de entrada: senha e depois apelido + sala.
 *
 * Os dois passos vivem na mesma página. Quem já tem cookie válido cai direto
 * no segundo, sem digitar a senha de novo.
 */

const NICK_KEY = 'concord:nick';
const ROOM_KEY = 'concord:room';

const stepPassword = document.getElementById('step-password');
const stepRoom = document.getElementById('step-room');
const passwordInput = document.getElementById('password');
const passwordError = document.getElementById('password-error');
const passwordSubmit = document.getElementById('password-submit');
const rememberInput = document.getElementById('remember');
const nickInput = document.getElementById('nick');
const roomInput = document.getElementById('room');
const roomError = document.getElementById('room-error');
const logoutButton = document.getElementById('logout');
const unsupported = document.getElementById('unsupported');

/** Mesma regra do servidor: o link tem que sobreviver a copiar e colar. */
function slugify(raw) {
  return raw.trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-_]/g, '').slice(0, 40);
}

function showError(element, message) {
  element.textContent = message;
  element.hidden = false;
}

function clearError(element) {
  element.hidden = true;
  element.textContent = '';
}

function goToRoomStep() {
  stepPassword.hidden = true;
  stepRoom.hidden = false;

  nickInput.value = localStorage.getItem(NICK_KEY) ?? '';
  roomInput.value = localStorage.getItem(ROOM_KEY) ?? '';

  (nickInput.value ? roomInput : nickInput).focus();
}

if (!navigator.mediaDevices?.getDisplayMedia) {
  unsupported.hidden = false;
}

/**
 * Quem já tem apelido e sala salvos vai direto para a sala de sempre.
 *
 * `?trocar` desliga isso: é por onde o botão "Sair" da sala volta para cá,
 * e sem ele a pessoa nunca conseguiria escolher outra sala nem deslogar.
 */
function lastRoom() {
  if (new URLSearchParams(window.location.search).has('trocar')) return null;

  const nick = (localStorage.getItem(NICK_KEY) ?? '').trim();
  const room = slugify(localStorage.getItem(ROOM_KEY) ?? '');
  return nick && room ? room : null;
}

function enterRoomOrAsk() {
  const room = lastRoom();
  if (room) window.location.replace(`/s/${encodeURIComponent(room)}`);
  else goToRoomStep();
}

// Quem volta com o cookie ainda válido pula a senha.
fetch('/api/session')
  .then((response) => response.json())
  .then((data) => {
    if (data.authenticated) enterRoomOrAsk();
  })
  .catch(() => {
    /* Sem sessão utilizável: o passo da senha já está na tela. */
  });

stepPassword.addEventListener('submit', async (event) => {
  event.preventDefault();
  clearError(passwordError);

  passwordSubmit.disabled = true;
  passwordSubmit.textContent = 'Verificando…';

  try {
    const response = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: passwordInput.value, remember: rememberInput.checked }),
    });

    if (response.ok) {
      enterRoomOrAsk();
      return;
    }

    const data = await response.json().catch(() => ({}));
    showError(passwordError, data.error ?? 'Não foi possível entrar.');
    passwordInput.setAttribute('aria-invalid', 'true');
    passwordInput.select();
  } catch {
    showError(passwordError, 'Servidor fora do ar. Tente de novo em instantes.');
  } finally {
    passwordSubmit.disabled = false;
    passwordSubmit.textContent = 'Entrar';
  }
});

passwordInput.addEventListener('input', () => {
  passwordInput.removeAttribute('aria-invalid');
  clearError(passwordError);
});

stepRoom.addEventListener('submit', (event) => {
  event.preventDefault();
  clearError(roomError);

  const nick = nickInput.value.trim();
  const room = slugify(roomInput.value);

  if (!nick) {
    showError(roomError, 'Escolha um apelido.');
    nickInput.focus();
    return;
  }

  if (!room) {
    showError(roomError, 'O nome da sala precisa ter letras ou números.');
    roomInput.focus();
    return;
  }

  localStorage.setItem(NICK_KEY, nick);
  localStorage.setItem(ROOM_KEY, room);

  window.location.href = `/s/${encodeURIComponent(room)}`;
});

logoutButton.addEventListener('click', async () => {
  await fetch('/api/logout', { method: 'POST' }).catch(() => {});
  window.location.reload();
});
