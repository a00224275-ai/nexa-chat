# Nexa — мессенджер на Node.js + Socket.io + SQLite

Один сервер, один порт (3000): раздаёт фронтенд (`public/index.html`), принимает сообщения через Socket.io и хранит всё в файле `data/nexa.db`.

## Структура
```
nexa-server/
├─ package.json          зависимости (express, socket.io, better-sqlite3)
├─ server.js             бэкенд: HTTP + Socket.io + SQLite
├─ ecosystem.config.js   конфиг PM2
├─ .gitignore
├─ README.md
├─ public/
│  └─ index.html         фронтенд (React + Tailwind с CDN, подключается через io())
└─ data/                 создаётся сам: nexa.db — вся история и пользователи
```

## Запуск на Ubuntu 22.04 / 24.04 (по шагам)
1. Подключитесь к серверу: `ssh user@IP_СЕРВЕРА`
2. Системные пакеты (нужны для сборки SQLite-модуля, если нет готового бинарника):
   `sudo apt update && sudo apt install -y curl build-essential python3 unzip`
3. Node.js 20 LTS:
   `curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -`
   `sudo apt install -y nodejs` и проверьте `node -v` (должно быть v20.x)
4. Загрузите проект. С вашего компьютера: `scp nexa-server.zip user@IP_СЕРВЕРА:~`
   На сервере: `unzip nexa-server.zip && cd nexa-server`
5. Установка зависимостей: `npm install --omit=dev`
6. Пробный запуск: `node server.js` → откройте `http://IP_СЕРВЕРА:3000` (остановка: Ctrl+C)
7. PM2 (автозапуск и перезапуск при падении):
   `sudo npm install -g pm2`
   `pm2 start ecosystem.config.js`
   `pm2 save`
   `pm2 startup` — выполните команду, которую он выведет, затем снова `pm2 save`
8. Порт: `sudo ufw allow OpenSSH && sudo ufw allow 3000/tcp && sudo ufw enable`
   (если у провайдера свой firewall — откройте TCP 3000 в его панели)

Полезно: `pm2 logs nexa`, `pm2 restart nexa`, `pm2 status`.

## HTTPS (рекомендуется)
Без HTTPS браузеры блокируют микрофон (голосовые) и буфер обмена на любом адресе, кроме localhost. Нужен домен, направленный на IP сервера.
```
sudo apt install -y nginx certbot python3-certbot-nginx
sudo nano /etc/nginx/sites-available/nexa
```
```
server {
  server_name chat.example.com;
  client_max_body_size 25m;
  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_read_timeout 86400;
  }
}
```
```
sudo ln -s /etc/nginx/sites-available/nexa /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d chat.example.com
sudo ufw allow 'Nginx Full'
```

## Как пользоваться
- Первый зарегистрированный пользователь автоматически становится владельцем (бейдж «Разработчик», галочка, Dev-панель: 7 быстрых кликов по версии в Настройках).
- Вход — по номеру телефона и паролю (от 6 символов). Для нового номера нужны ещё имя и @username.
- Друг регистрируется на том же адресе, вы находите его через поиск по номеру или @username и пишете — сообщения идут мгновенно.
- Секретный код создания канала по умолчанию `11`, меняется в Dev-панели и хранится только на сервере.

## Резервная копия и обновление
- Копия: остановите `pm2 stop nexa`, скопируйте `data/nexa.db` (и `nexa.db-wal`, `nexa.db-shm`, если есть), запустите `pm2 start nexa`.
- Обновление кода: замените файлы, `npm install --omit=dev`, `pm2 restart nexa`.
- Запускайте строго один экземпляр процесса (SQLite и онлайн-статусы живут в нём).

## Переменные окружения
`PORT` (по умолчанию 3000), `DATA_DIR` (по умолчанию `./data`).

## Если `npm install` падает на better-sqlite3
Проверьте Node 20 LTS и установленные `build-essential python3`, затем `rm -rf node_modules && npm install --omit=dev`.

## Ограничения
- При входе загружаются последние 200 сообщений каждого чата (старые в интерфейсе не подгружаются).
- Фото, видео (до 15 МБ) и голосовые хранятся в базе в виде base64 — для больших нагрузок их лучше выносить в файловое хранилище.
- Звонки — по-прежнему имитация экрана вызова (без WebRTC).
- Правило «от 1000 подписчиков» при создании канала проверяется на клиенте; секретный код проверяется сервером.
