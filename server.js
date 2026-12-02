const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID || '';
const REFERRAL_PERCENT = 10;

const DB_FILE = path.join(__dirname, 'db.json');

function loadDB() {
  try {
    if (fs.existsSync(DB_FILE)) {
      return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    }
  } catch (e) {
    console.error('DB load error:', e);
  }
  return { users: {}, withdrawals: [] };
}

function saveDB(db) {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf8');
  } catch (e) {
    console.error('DB save error:', e);
  }
}

async function notifyAdmin(text) {
  if (!BOT_TOKEN || !ADMIN_CHAT_ID) return;
  try {
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: ADMIN_CHAT_ID,
        text,
        parse_mode: 'HTML'
      })
    });
  } catch (e) {
    console.error('Telegram notify error:', e);
  }
}

// Проверка работы сервера
app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'Antiquary Referral Server' });
});

// 1. Регистрация игрока и привязка реферала
app.post('/api/register', (req, res) => {
  const { userId, name, invitedBy } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId required' });

  const db = loadDB();
  const uid = String(userId);

  if (!db.users[uid]) {
    db.users[uid] = {
      id: uid,
      name: name || `User ${uid.slice(-4)}`,
      invitedBy: '',
      friends: [],
      totalEarned: 0,
      pendingBonus: 0,
      joinedAt: Date.now()
    };

    // Привязываем реферала, если пришёл по ссылке ref_<ID>
    if (invitedBy && typeof invitedBy === 'string' && invitedBy.startsWith('ref_')) {
      const inviterId = invitedBy.replace('ref_', '');
      if (inviterId && inviterId !== uid) {
        db.users[uid].invitedBy = inviterId;

        if (!db.users[inviterId]) {
          db.users[inviterId] = {
            id: inviterId,
            name: `User ${inviterId.slice(-4)}`,
            invitedBy: '',
            friends: [],
            totalEarned: 0,
            pendingBonus: 0,
            joinedAt: Date.now()
          };
        }

        const alreadyExists = db.users[inviterId].friends.some(f => f.id === uid);
        if (!alreadyExists) {
          db.users[inviterId].friends.push({
            id: uid,
            name: db.users[uid].name,
            joinedAt: Date.now(),
            withdrawnTotal: 0,
            bonusEarned: 0
          });
        }
      }
    }
    saveDB(db);
  }

  res.json({ ok: true, user: db.users[uid] });
});

// 2. Получение списка друзей и заработанных 10%
app.get('/api/referrals/:userId', (req, res) => {
  const db = loadDB();
  const uid = String(req.params.userId);
  const user = db.users[uid] || { friends: [], totalEarned: 0, pendingBonus: 0 };

  res.json({
    friends: user.friends || [],
    totalEarned: user.totalEarned || 0,
    pendingBonus: user.pendingBonus || 0
  });
});

// 3. Фиксация вывода друга + начисление 10% пригласившему
app.post('/api/withdraw', async (req, res) => {
  const { userId, amount, address } = req.body;
  const numAmount = Number(amount);
  if (!userId || !numAmount || numAmount <= 0 || !address) {
    return res.status(400).json({ error: 'Invalid withdrawal data' });
  }

  const db = loadDB();
  const uid = String(userId);
  const user = db.users[uid];
  let bonusCredited = 0;
  let inviterId = '';

  if (user && user.invitedBy && db.users[user.invitedBy]) {
    inviterId = user.invitedBy;
    bonusCredited = Math.round(numAmount * (REFERRAL_PERCENT / 100) * 1000) / 1000;

    const inviter = db.users[inviterId];
    inviter.totalEarned = Math.round((inviter.totalEarned + bonusCredited) * 1000) / 1000;
    inviter.pendingBonus = Math.round((inviter.pendingBonus + bonusCredited) * 1000) / 1000;

    const friendEntry = inviter.friends.find(f => f.id === uid);
    if (friendEntry) {
      friendEntry.withdrawnTotal = Math.round((friendEntry.withdrawnTotal + numAmount) * 1000) / 1000;
      friendEntry.bonusEarned = Math.round((friendEntry.bonusEarned + bonusCredited) * 1000) / 1000;
    }
  }

  db.withdrawals.unshift({
    id: `wd_${Date.now()}`,
    userId: uid,
    amount: numAmount,
    address,
    inviterId,
    bonusCredited,
    createdAt: Date.now()
  });

  saveDB(db);

  // Уведомление админу в Telegram
  await notifyAdmin(
    `💸 <b>Новая заявка на вывод</b>\n` +
    `Игрок ID: <code>${uid}</code>\n` +
    `Сумма: <b>${numAmount} TON</b>\n` +
    `Кошелёк: <code>${address}</code>` +
    (inviterId ? `\n🎁 Бонус рефереру (<code>${inviterId}</code>): <b>+${bonusCredited} TON (10%)</b>` : '')
  );

  res.json({ ok: true, bonusCredited });
});

// 4. Зачисление накопленного реферального бонуса на баланс игры
app.post('/api/claim-bonus', (req, res) => {
  const { userId } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId required' });

  const db = loadDB();
  const uid = String(userId);
  const user = db.users[uid];

  if (!user || !user.pendingBonus || user.pendingBonus <= 0) {
    return res.json({ ok: true, claimed: 0 });
  }

  const claimed = user.pendingBonus;
  user.pendingBonus = 0;
  saveDB(db);

  res.json({ ok: true, claimed });
});

app.listen(PORT, () => {
  console.log(`Antiquary Referral Server running on port ${PORT}`);
});