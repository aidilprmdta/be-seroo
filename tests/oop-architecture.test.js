import test from "node:test";
import assert from "node:assert/strict";
import { AppError } from "../src/core/AppError.js";
import { BaseService } from "../src/core/BaseService.js";
import { AuthError } from "../src/auth/errors.js";
import { PosError } from "../src/pos/errors.js";
import { AuthService, createAuthService } from "../src/auth/service.js";
import { DashboardService } from "../src/dashboard/service.js";
import { RecipeService } from "../src/recipes/service.js";
import { AuditService } from "../src/audit/service.js";
import { CatalogService } from "../src/catalog/service.js";
import { ClosingService } from "../src/closings/service.js";
import { ReportService } from "../src/reports/service.js";
import { ShopeeFoodService } from "../src/shopee-food/service.js";
import { ShiftHandoverService } from "../src/shift-handover/service.js";
import { NotificationService } from "../src/notifications/service.js";
import { ReceiptService } from "../src/receipt/service.js";
import { LossReportService } from "../src/loss-reports/service.js";
import { OutletService } from "../src/outlets/service.js";
import { AccountService } from "../src/accounts/service.js";
import { InventoryService } from "../src/inventory/service.js";
import { ExpenseService } from "../src/expenses/service.js";
import { PosRoutes } from "../src/pos/routes.js";

test("OOP Abstraction: BaseService cannot be instantiated directly", () => {
  assert.throws(() => new BaseService({}), TypeError);
});

test("OOP Inheritance & Polymorphism: Domain errors extend AppError and serialize consistently", () => {
  const authErr = new AuthError("INVALID_CREDENTIALS", 401, "Invalid");
  const posErr = new PosError("PERIOD_CLOSED", 400, "Closed");

  assert.ok(authErr instanceof AppError);
  assert.ok(posErr instanceof AppError);
  assert.equal(authErr.name, "AuthError");
  assert.equal(posErr.name, "PosError");
  assert.deepEqual(authErr.toJSON("req-1"), {
    success: false,
    error: { code: "INVALID_CREDENTIALS", message: "Invalid", requestId: "req-1" },
  });
});

test("OOP Inheritance & Wrapper Compatibility: All backend services extend BaseService", () => {
  const fakePrisma = { $transaction: async (fn) => fn(fakePrisma) };
  const services = [
    createAuthService({ prisma: fakePrisma, accessTokenSecret: "secret" }),
    new DashboardService({ prisma: fakePrisma }),
    new RecipeService(fakePrisma),
    new AuditService(fakePrisma),
    new CatalogService(fakePrisma),
    new ClosingService(fakePrisma),
    new ReportService(fakePrisma),
    new ShopeeFoodService({ prisma: fakePrisma }),
    new ShiftHandoverService({ prisma: fakePrisma }),
    new NotificationService({ prisma: fakePrisma }),
    new ReceiptService({ prisma: fakePrisma }),
    new LossReportService({ prisma: fakePrisma }),
    new OutletService({ prisma: fakePrisma }),
    new AccountService({ prisma: fakePrisma }),
    new InventoryService({ prisma: fakePrisma }),
    new ExpenseService({ prisma: fakePrisma }),
    new PosRoutes({ prisma: fakePrisma }),
  ];

  assert.ok(services[0] instanceof AuthService);
  for (const service of services) {
    assert.ok(service instanceof BaseService);
  }
});
