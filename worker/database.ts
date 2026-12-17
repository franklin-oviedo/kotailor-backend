import { PrismaPostgresAdapter } from '@prisma/adapter-ppg';
import { PrismaClient } from './generated/prisma/client.js';

export function createDatabase(connectionString: string): PrismaClient {
  return new PrismaClient({ adapter: new PrismaPostgresAdapter({ connectionString }) });
}

export async function checkDatabase(connectionString: string): Promise<void> {
  const prisma = createDatabase(connectionString);
  try {
    await prisma.$queryRaw`SELECT 1`;
  } finally {
    await prisma.$disconnect();
  }
}
