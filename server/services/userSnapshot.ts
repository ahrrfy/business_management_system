import { eq } from "drizzle-orm";
import { fullEmployeeName } from "@shared/hr";
import { employees, users } from "../../drizzle/schema";
import type { Tx } from "../db";

const ASCII_LOGIN_HANDLE_RX = /^[a-z0-9._-]+$/i;

/** اسم المستخدم وقت تنفيذ المستند — لقطة ثابتة بالاسم العربي الكامل للموظف للتدقيق والطباعة. */
export async function userNameSnapshot(tx: Tx, userId: number): Promise<string | null> {
  const row = (
    await tx
      .select({
        name: users.name,
        username: users.username,
        firstName: employees.firstName,
        fatherName: employees.fatherName,
        grandfatherName: employees.grandfatherName,
        lastName: employees.lastName,
      })
      .from(users)
      .leftJoin(employees, eq(employees.userId, users.id))
      .where(eq(users.id, userId))
      .limit(1)
  )[0];
  const userName = row?.name?.trim() || "";
  const empName = row
    ? fullEmployeeName({
        firstName: row.firstName,
        fatherName: row.fatherName,
        grandfatherName: row.grandfatherName,
        lastName: row.lastName,
      })
    : "";
  if (empName && (!userName || ASCII_LOGIN_HANDLE_RX.test(userName))) {
    return empName;
  }
  return userName || empName || row?.username?.trim() || `user-${userId}`;
}
