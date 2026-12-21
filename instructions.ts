import { Database } from 'bun:sqlite';

export function instructionQueue(db: Database, seat: string) {
  db.run(`CREATE TABLE IF NOT EXISTS forge_instructions (
    id TEXT PRIMARY KEY, seat TEXT NOT NULL, text TEXT NOT NULL, mailId INTEGER NOT NULL
  )`);
  return {
    submit(id: string, text: string) {
      return db.transaction(() => {
        const existing = db.query<{seat:string; text:string}, [string]>('SELECT seat,text FROM forge_instructions WHERE id=?').get(id);
        if (existing) {
          if (existing.seat !== seat || existing.text !== text) throw new Error('Instruction ID already belongs to a different request.');
          return;
        }
        const mail = db.run('INSERT INTO forge_mail(seat,text) VALUES (?,?)', [seat,text]);
        db.run('INSERT INTO forge_instructions(id,seat,text,mailId) VALUES (?,?,?,?)', [id,seat,text,Number(mail.lastInsertRowid)]);
      }).immediate();
    },
    list() {
      return db.query<{id:string; text:string; state:string}, [string]>(`SELECT i.id,i.text,
        CASE m.state WHEN 'handed' THEN 'delivered' WHEN 'claimed' THEN 'uncertain' ELSE 'queued' END AS state
        FROM forge_instructions i JOIN forge_mail m ON m.id=i.mailId WHERE i.seat=? ORDER BY m.id DESC LIMIT 20`).all(seat);
    },
  };
}
