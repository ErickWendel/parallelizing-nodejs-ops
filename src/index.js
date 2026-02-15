import { getMongoConnection, getPostgresConnection } from './db.js'
import cliProgress from 'cli-progress'
import Tasklets from '@wendelmax/tasklets'
import path from 'node:path'

// Configure Tasklets worker pool
const tasklets = new Tasklets()
tasklets.configure({
    maxWorkers: 8,
    minWorkers: 8,
    idleTimeout: 30000,
    workload: 'io',
    adaptive: true,
})

// Worker module path (CJS module loaded via require() inside worker threads)
const INSERT_WORKER = `MODULE:${path.join(import.meta.dirname, 'insert-worker.cjs')}`

// Connect to databases
const mongoDB = await getMongoConnection()
const postgresDB = await getPostgresConnection()

const ITEMS_PER_PAGE = 4000

// Clean Postgres before migration
await postgresDB.students.deleteAll()

// Async generator to paginate through MongoDB
async function* getAllPagedData(itemsPerPage, page = 0) {
    const data = mongoDB.students.find().skip(page).limit(itemsPerPage)
    const items = await data.toArray()
    if (!items.length) return

    yield items

    yield* getAllPagedData(itemsPerPage, page += itemsPerPage)
}

const total = await mongoDB.students.countDocuments()

// Progress bar
const progress = new cliProgress.SingleBar({
    format: 'progress [{bar}] {percentage}% | {value}/{total} | {duration}s',
    clearOnComplete: false,
}, cliProgress.Presets.shades_classic)

progress.start(total, 0)

// Process all pages in parallel using tasklets
const promises = []

for await (const items of getAllPagedData(ITEMS_PER_PAGE)) {
    // Convert MongoDB docs to plain objects (strip ObjectId etc.)
    const plainItems = items.map(({ name, email, age, registeredAt }) => ({ name, email, age, registeredAt }))

    const promise = tasklets.run(INSERT_WORKER, plainItems).then(count => {
        progress.increment(count)
    })
    promises.push(promise)
}

await Promise.all(promises)

progress.stop()

const insertedOnPostgres = await postgresDB.students.count()
console.log(`total on MongoDB ${total} and total on PostGres ${insertedOnPostgres}`)
console.log(`are the same? ${total === insertedOnPostgres ? 'yes' : 'no'}`)

// Cleanup
await mongoDB.client.close()
await postgresDB.client.end()
await tasklets.terminate()
process.exit()
