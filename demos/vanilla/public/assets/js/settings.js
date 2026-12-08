import { initShell, getMe } from './lib.js';

initShell();

const form = document.querySelector('.settings-form');
const nameInput = form.querySelector('#display-name');
const status = form.querySelector('.settings-form__status');
let timer;

getMe().then((me) => { if (!nameInput.value) nameInput.value = me.name; }).catch(() => {});

form.addEventListener('submit', (e) => {
  e.preventDefault();
  status.textContent = 'Saved';
  status.classList.add('settings-form__status--visible');
  clearTimeout(timer);
  timer = setTimeout(() => {
    status.textContent = '';
    status.classList.remove('settings-form__status--visible');
  }, 2000);
});
