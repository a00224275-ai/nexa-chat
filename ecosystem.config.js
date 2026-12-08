// PM2: запускать строго в одном экземпляре (SQLite + онлайн-статусы хранятся в этом процессе)
module.exports = {
  apps: [{
    name: 'nexa',
    script: 'server.js',
    instances: 1,
    exec_mode: 'fork',
    autorestart: true,
    max_memory_restart: '500M',
    env: { NODE_ENV: 'production', PORT: 3000 }
  }]
};
