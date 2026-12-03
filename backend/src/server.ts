import { app } from './app.js'
import { env } from './config/env.js'
import { startReplicationWorker } from './modules/replication/replication.worker.js'

app.listen(env.APP_PORT, () => {
  console.log(`Backend running on http://localhost:${env.APP_PORT}`)
  startReplicationWorker()
})
