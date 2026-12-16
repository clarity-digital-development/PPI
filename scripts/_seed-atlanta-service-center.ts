/**
 * Idempotent seed for the Atlanta service center (Ryan, Slack 2026-12-14):
 *   - Atlanta + 45 road miles free radius
 *   - Same out-of-area pricing beyond 45 mi ($25 base covers next 20 mi, then
 *     $2/mi per trip, charged at install and pickup)
 *   - Pre-booking open immediately for install dates starting 2027-02-01
 *
 *   npx tsx scripts/_seed-atlanta-service-center.ts
 */
import { readFileSync } from 'fs'
import { PrismaClient } from '@prisma/client'
import { Pool } from 'pg'
import { PrismaPg } from '@prisma/adapter-pg'
import { poolConfig } from '../lib/db/pool-config'

for (const f of ['.env.local', '.env']) {
  try {
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
    }
  } catch {}
}

const connectionString = process.env.DATABASE_URL
if (!connectionString) {
  console.error('DATABASE_URL is not set. Aborting.')
  process.exit(1)
}

const pool = new Pool(poolConfig(connectionString))
const prisma = new PrismaClient({
  adapter: new PrismaPg(pool),
})

const ATLANTA = {
  name: 'Atlanta',
  addressLine: null,
  city: 'Atlanta',
  state: 'GA',
  zip: '30303',
  lat: 33.7490,
  lng: -84.3880,
  standardMinutes: 45,
  surchargeMinutes: 90,
  surchargeCents: 5000,
  freeRadiusMiles: 45,
  includedOverageMiles: 20,
  perMileCents: 200,
  baseFeeCents: 2500,
  contactPhone: '859-395-8188',
  availableFrom: '2027-02-01',
  isActive: true,
} as const

async function main() {
  const existing = await prisma.serviceCenter.findUnique({
    where: { name: ATLANTA.name },
    select: { id: true, freeRadiusMiles: true, availableFrom: true, isActive: true },
  })

  if (!existing) {
    const created = await prisma.serviceCenter.create({
      data: ATLANTA,
      select: { id: true, name: true, freeRadiusMiles: true, availableFrom: true },
    })
    await prisma.auditLog.create({
      data: {
        action: 'service_center.create',
        targetType: 'service_center',
        targetId: created.id,
        actorRole: 'system',
        metadata: {
          source: 'script:_seed-atlanta-service-center',
          ...ATLANTA,
        },
      },
    })
    console.log('Created Atlanta service center:', created)
  } else {
    console.log('Atlanta service center already exists (unchanged):', existing)
  }

  await prisma.$disconnect()
  await pool.end()
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
