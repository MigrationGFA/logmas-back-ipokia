import { PrismaClient, Role } from "@prisma/client";

import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import "dotenv/config";
import bcrypt from "bcryptjs";

// ───────────────────────────────────────────────────────────────────────────
// Staff role accounts (standalone, Ipokia)
//
// Creates ONE starter account per staff role, mirroring the role structure
// of the Ijebu North East deployment. These are starter logins only: every
// account shares the temporary password below and it MUST be changed after
// first sign-in, from the profile page. Re-running is safe (upsert by
// email); it never overwrites an account that already exists beyond
// confirming the role and active flags.
//
//   npx --yes -p ts-node -p typescript ts-node prisma/seed.staff.ts
//   (or: npm run seed:staff, where ts-node is installed)
//
// Temporary password for every account below: Ipokia@2026
// ───────────────────────────────────────────────────────────────────────────

const TEMP_PASSWORD = "Ipokia@2026";
const DOMAIN = "ipokia.getfundedafrica.com";

const STAFF: { email: string; firstName: string; lastName: string; role: Role }[] = [
  { email: `superadmin@${DOMAIN}`, firstName: "Super", lastName: "Admin", role: "super_admin" },
  { email: `lgaadmin@${DOMAIN}`, firstName: "LGA", lastName: "Admin", role: "lga_admin" },
  { email: `treasurer@${DOMAIN}`, firstName: "Council", lastName: "Treasurer", role: "treasurer" },
  { email: `chairman@${DOMAIN}`, firstName: "Executive", lastName: "Chairman", role: "chairman" },
  { email: `auditor@${DOMAIN}`, firstName: "Council", lastName: "Auditor", role: "auditor" },
  { email: `subadmin@${DOMAIN}`, firstName: "Sub", lastName: "Admin", role: "sub_admin" },
  { email: `fieldofficer@${DOMAIN}`, firstName: "Field", lastName: "Officer", role: "field_officer" },
  { email: `councillor@${DOMAIN}`, firstName: "Ward", lastName: "Councillor", role: "ward_councillor" },
];

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
});

const adapter = new PrismaPg(pool);

const prisma = new PrismaClient({ adapter });

async function main() {
  const password = await bcrypt.hash(TEMP_PASSWORD, 12);
  for (const account of STAFF) {
    const user = await prisma.user.upsert({
      where: { email: account.email },
      update: { role: account.role, isActive: true },
      create: {
        ...account,
        password,
        emailVerifiedAt: new Date(),
        onboardingCompleted: true,
        isActive: true,
      },
    });
    console.log(`staff account ready: ${user.email} (${user.role})`);
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
