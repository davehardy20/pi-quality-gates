import { describe, expect, it } from "vitest";
import {
  decidePushGate,
  type GateDecision,
} from "../src/pr-gate/gate-decision.js";
import { createPassTokenStore } from "../src/pr-gate/pass-token-store.js";
import type { ReviewReport } from "../src/shared/review-types.js";

function makeReport(overrides: Partial<ReviewReport> = {}): ReviewReport {
  return {
    status: "PASS",
    confidence: "HIGH",
    findings: [],
    verified: [],
    unverifiable: [],
    summary: "",
    ...overrides,
  };
}

describe("decidePushGate", () => {
  it.each(["ISSUES", "CANNOT_REVIEW"] as const)(
    "revokes an older PASS when a %s report arrives",
    (status) => {
      const tokens = createPassTokenStore();
      tokens.stampPass({ sha: "head123", passedAt: 1, reportStatus: "PASS" });
      const input = {
        action: "push" as const,
        headSha: "head123",
        baseSha: "base000",
        tokens,
      };
      expect(
        decidePushGate({ ...input, reviewReport: makeReport({ status }) })
          .verdict,
      ).toBe("block");
      expect(decidePushGate(input).verdict).toBe("block");
    },
  );

  describe("push / pr_create with an active PASS token for HEAD", () => {
    it("ALLOWs when a PASS token exists for the exact HEAD sha", () => {
      const tokens = createPassTokenStore();
      tokens.stampPass({
        sha: "head123",
        passedAt: 1000,
        reportStatus: "PASS",
      });
      const decision = decidePushGate({
        action: "push",
        headSha: "head123",
        tokens,
        baseSha: "base000",
      });
      expect(decision.verdict).toBe("allow");
      expect(decision.reason).toBeUndefined();
    });

    it("ALLOWs pr_create the same way as push", () => {
      const tokens = createPassTokenStore();
      tokens.stampPass({
        sha: "head123",
        passedAt: 1000,
        reportStatus: "PASS",
      });
      const decision = decidePushGate({
        action: "pr_create",
        headSha: "head123",
        tokens,
        baseSha: "base000",
      });
      expect(decision.verdict).toBe("allow");
    });
  });

  describe("push / pr_create WITHOUT a PASS token", () => {
    it("BLOCKs with a steer-to-review reason when no token exists", () => {
      const tokens = createPassTokenStore();
      const decision = decidePushGate({
        action: "push",
        headSha: "head123",
        tokens,
        baseSha: "base000",
      });
      expect(decision.verdict).toBe("block");
      expect(decision.reason).toContain("head123");
      // The block reason must instruct the agent to run the review
      expect(decision.steer).toMatch(/pr-review|review/i);
    });

    it("BLOCKs when a token exists for a DIFFERENT sha (new commit)", () => {
      const tokens = createPassTokenStore();
      tokens.stampPass({
        sha: "old1234",
        passedAt: 1000,
        reportStatus: "PASS",
      });
      const decision = decidePushGate({
        action: "push",
        headSha: "new1234",
        tokens,
        baseSha: "base000",
      });
      expect(decision.verdict).toBe("block");
    });
  });

  describe("PASS stamping from a review report", () => {
    it("stamps a token when a PASS report is provided for the HEAD", () => {
      const tokens = createPassTokenStore();
      const decision = decidePushGate({
        action: "push",
        headSha: "head123",
        tokens,
        baseSha: "base000",
        reviewReport: makeReport({ status: "PASS" }),
      });
      // Review came back PASS — gate allows the push
      expect(decision.verdict).toBe("allow");
      // And the token is now stamped for future calls
      expect(tokens.hasPass("head123")).toBe(true);
    });

    it("does NOT stamp on ISSUES and BLOCKs with a fix steer", () => {
      const tokens = createPassTokenStore();
      const decision = decidePushGate({
        action: "push",
        headSha: "head123",
        tokens,
        baseSha: "base000",
        reviewReport: makeReport({ status: "ISSUES" }),
      });
      expect(decision.verdict).toBe("block");
      expect(tokens.hasPass("head123")).toBe(false);
      // Must steer toward fixing the issues
      expect(decision.steer).toMatch(/fix|issu/i);
    });

    it("does NOT stamp on CANNOT_REVIEW and BLOCKs", () => {
      const tokens = createPassTokenStore();
      const decision = decidePushGate({
        action: "push",
        headSha: "head123",
        tokens,
        baseSha: "base000",
        reviewReport: makeReport({ status: "CANNOT_REVIEW" }),
      });
      expect(decision.verdict).toBe("block");
      expect(tokens.hasPass("head123")).toBe(false);
    });
  });

  describe("diff truncation -> PARTIAL (no full PASS on partial coverage)", () => {
    const truncatedCoverage = {
      truncated: true,
      omittedLines: 500,
      maxLines: 4000,
    };
    const fullCoverage = { truncated: false, omittedLines: 0, maxLines: 4000 };

    it("BLOCKs (PARTIAL) on a PASS report whose diff was truncated; no token stamped", () => {
      const tokens = createPassTokenStore();
      const decision = decidePushGate({
        action: "push",
        headSha: "head123",
        tokens,
        baseSha: "base000",
        reviewReport: makeReport({
          status: "PASS",
          diffCoverage: truncatedCoverage,
        }),
      });
      expect(decision.verdict).toBe("block");
      expect(decision.reason).toMatch(/PARTIAL|truncated/i);
      expect(tokens.hasPass("head123")).toBe(false);
    });

    it("ALLOWs and stamps on a PASS report with full (non-truncated) coverage", () => {
      const tokens = createPassTokenStore();
      const decision = decidePushGate({
        action: "push",
        headSha: "head123",
        tokens,
        baseSha: "base000",
        reviewReport: makeReport({
          status: "PASS",
          diffCoverage: fullCoverage,
        }),
      });
      expect(decision.verdict).toBe("allow");
      expect(tokens.hasPass("head123")).toBe(true);
    });

    it("ALLOWs on a PASS report with no diffCoverage (direct-inspection / legacy path)", () => {
      const tokens = createPassTokenStore();
      const decision = decidePushGate({
        action: "push",
        headSha: "head123",
        tokens,
        baseSha: "base000",
        reviewReport: makeReport({ status: "PASS" }),
      });
      expect(decision.verdict).toBe("allow");
      expect(tokens.hasPass("head123")).toBe(true);
    });

    it("BLOCKs auto-PASS (autoPassOnNitOnly) on a truncated NIT-only report with passing tests", () => {
      const tokens = createPassTokenStore();
      const decision = decidePushGate({
        action: "push",
        headSha: "head123",
        tokens,
        baseSha: "base000",
        autoPassOnNitOnly: true,
        reviewReport: makeReport({
          status: "ISSUES",
          findings: [
            {
              severity: "NIT",
              domain: "quality",
              title: "naming",
              file: "src/y.ts",
              rule: "naming",
              issue: "x",
              evidence: "x",
              suggestion: "x",
            },
          ],
          testExecution: { status: "PASS", summary: "tests pass" },
          diffCoverage: truncatedCoverage,
        }),
      });
      expect(decision.verdict).toBe("block");
      expect(tokens.hasPass("head123")).toBe(false);
    });

    it("ESCALATES on a CRITICAL security finding even when the diff is truncated", () => {
      const tokens = createPassTokenStore();
      const decision = decidePushGate({
        action: "push",
        headSha: "head123",
        tokens,
        baseSha: "base000",
        reviewReport: makeReport({
          status: "ISSUES",
          diffCoverage: truncatedCoverage,
          findings: [
            {
              severity: "CRITICAL",
              domain: "security",
              title: "RCE",
              file: "src/x.ts",
              rule: "no-rce",
              issue: "eval of user input",
              evidence: "eval(req.body)",
              suggestion: "don't",
            },
          ],
        }),
      });
      expect(decision.verdict).toBe("escalate");
      expect(decision.requiresHumanAck).toBe(true);
    });
  });

  describe("CRITICAL security escalation", () => {
    it("ESCALATES (human ack required) on a CRITICAL security finding", () => {
      const tokens = createPassTokenStore();
      const decision = decidePushGate({
        action: "push",
        headSha: "head123",
        tokens,
        baseSha: "base000",
        reviewReport: makeReport({
          status: "ISSUES",
          findings: [
            {
              severity: "CRITICAL",
              domain: "security",
              title: "RCE",
              file: "src/x.ts",
              rule: "no-rce",
              issue: "eval of user input",
              evidence: "eval(req.body)",
              suggestion: "don't",
            },
          ],
        }),
      });
      expect(decision.verdict).toBe("escalate");
      expect(decision.requiresHumanAck).toBe(true);
    });

    it("ESCALATES even if other findings are non-critical", () => {
      const tokens = createPassTokenStore();
      const decision = decidePushGate({
        action: "push",
        headSha: "head123",
        tokens,
        baseSha: "base000",
        reviewReport: makeReport({
          status: "ISSUES",
          findings: [
            {
              severity: "NIT",
              domain: "quality",
              title: "naming",
              file: "src/y.ts",
              rule: "naming",
              issue: "x",
              evidence: "x",
              suggestion: "x",
            },
            {
              severity: "CRITICAL",
              domain: "security",
              title: "sql injection",
              file: "src/db.ts",
              rule: "no-sqli",
              issue: "concatenated query",
              evidence: "x",
              suggestion: "x",
            },
          ],
        }),
      });
      expect(decision.verdict).toBe("escalate");
    });

    it("does NOT escalate on a non-security CRITICAL (treats as fix loop)", () => {
      const tokens = createPassTokenStore();
      const decision = decidePushGate({
        action: "push",
        headSha: "head123",
        tokens,
        baseSha: "base000",
        reviewReport: makeReport({
          status: "ISSUES",
          findings: [
            {
              severity: "CRITICAL",
              domain: "correctness",
              title: "off-by-one",
              file: "src/loop.ts",
              rule: "bounds",
              issue: "x",
              evidence: "x",
              suggestion: "x",
            },
          ],
        }),
      });
      // Correctness CRITICAL goes to the fix loop, not human escalation
      expect(decision.verdict).toBe("block");
    });
  });

  describe("fail-safe behavior", () => {
    it("BLOCKs when headSha is empty/malformed (cannot prove a pass)", () => {
      const tokens = createPassTokenStore();
      const decision = decidePushGate({
        action: "push",
        headSha: "",
        tokens,
        baseSha: "base000",
      });
      expect(decision.verdict).toBe("block");
    });

    it("BLOCKs (never allows) when the gate action is unrecognized", () => {
      const tokens = createPassTokenStore();
      tokens.stampPass({
        sha: "head123",
        passedAt: 1000,
        reportStatus: "PASS",
      });
      // Unrecognized action — must NOT silently allow
      const decision = decidePushGate({
        action: "something_else" as "push",
        headSha: "head123",
        tokens,
        baseSha: "base000",
      });
      expect(decision.verdict).toBe("block");
    });
  });

  describe("no-op actions", () => {
    it("passes through (allow) for non-gated actions", () => {
      const tokens = createPassTokenStore();
      const decision = decidePushGate({
        action: "other",
        headSha: "head123",
        tokens,
        baseSha: "base000",
      });
      expect(decision.verdict).toBe("noop");
    });
  });

  describe("GateDecision type shape", () => {
    it("always returns a verdict and a reason when blocking/escalating", () => {
      const tokens = createPassTokenStore();
      const blocked = decidePushGate({
        action: "push",
        headSha: "head123",
        tokens,
        baseSha: "base000",
      });
      const escalation = decidePushGate({
        action: "push",
        headSha: "head123",
        tokens,
        baseSha: "base000",
        reviewReport: makeReport({
          status: "ISSUES",
          findings: [
            {
              severity: "CRITICAL",
              domain: "security",
              title: "x",
              file: "x",
              rule: "x",
              issue: "x",
              evidence: "x",
              suggestion: "x",
            },
          ],
        }),
      });
      const allow = decidePushGate({
        action: "push",
        headSha: "head123",
        tokens,
        baseSha: "base000",
        reviewReport: makeReport({ status: "PASS" }),
      });

      const checkShape = (d: GateDecision) => {
        expect(d).toHaveProperty("verdict");
        if (d.reason) {
          expect(typeof d.reason).toBe("string");
          expect(d.reason.length).toBeGreaterThan(0);
        }
      };
      checkShape(blocked);
      checkShape(escalation);
      checkShape(allow);
    });
  });
});

describe("C6 opt-in below-threshold auto-PASS (autoPassOnNitOnly)", () => {
  function nitFinding() {
    return {
      severity: "NIT" as const,
      domain: "quality" as const,
      title: "naming",
      file: "src/y.ts",
      rule: "naming",
      issue: "x",
      evidence: "x",
      suggestion: "x",
    };
  }

  it("BLOCKs (default) on a NIT-only ISSUES report when the flag is OFF", () => {
    const tokens = createPassTokenStore();
    const decision = decidePushGate({
      action: "push",
      headSha: "head123",
      tokens,
      baseSha: "base000",
      reviewReport: makeReport({ status: "ISSUES", findings: [nitFinding()] }),
    });
    expect(decision.verdict).toBe("block");
    expect(tokens.hasPass("head123")).toBe(false);
  });

  it("ALLOWs and stamps on a NIT-only ISSUES report with passing tests when the flag is ON", () => {
    const tokens = createPassTokenStore();
    const decision = decidePushGate({
      action: "push",
      headSha: "head123",
      tokens,
      baseSha: "base000",
      autoPassOnNitOnly: true,
      reviewReport: makeReport({
        status: "ISSUES",
        findings: [nitFinding()],
        testExecution: { status: "PASS", summary: "tests pass" },
      }),
    });
    expect(decision.verdict).toBe("allow");
    expect(tokens.hasPass("head123")).toBe(true);
  });

  it("ALLOWs and stamps on an ISSUES report with NO findings and passing tests when the flag is ON", () => {
    const tokens = createPassTokenStore();
    const decision = decidePushGate({
      action: "push",
      headSha: "head123",
      tokens,
      baseSha: "base000",
      autoPassOnNitOnly: true,
      reviewReport: makeReport({
        status: "ISSUES",
        findings: [],
        testExecution: { status: "PASS", summary: "tests pass" },
      }),
    });
    expect(decision.verdict).toBe("allow");
    expect(tokens.hasPass("head123")).toBe(true);
  });

  it("BLOCKs even with the flag ON when a WARNING is present", () => {
    const tokens = createPassTokenStore();
    const decision = decidePushGate({
      action: "push",
      headSha: "head123",
      tokens,
      baseSha: "base000",
      autoPassOnNitOnly: true,
      reviewReport: makeReport({
        status: "ISSUES",
        findings: [
          nitFinding(),
          {
            severity: "WARNING",
            domain: "correctness",
            title: "null",
            file: "src/x.ts",
            rule: "null",
            issue: "x",
            evidence: "x",
            suggestion: "x",
          },
        ],
      }),
    });
    expect(decision.verdict).toBe("block");
    expect(tokens.hasPass("head123")).toBe(false);
  });

  it("BLOCKs (does NOT auto-pass) on a non-security CRITICAL even with the flag ON", () => {
    const tokens = createPassTokenStore();
    const decision = decidePushGate({
      action: "push",
      headSha: "head123",
      tokens,
      baseSha: "base000",
      autoPassOnNitOnly: true,
      reviewReport: makeReport({
        status: "ISSUES",
        findings: [
          {
            severity: "CRITICAL",
            domain: "correctness",
            title: "off-by-one",
            file: "src/loop.ts",
            rule: "bounds",
            issue: "x",
            evidence: "x",
            suggestion: "x",
          },
        ],
      }),
    });
    expect(decision.verdict).toBe("block");
    expect(tokens.hasPass("head123")).toBe(false);
  });

  it("does NOT auto-pass when test execution FAILED (FAIL gate preserved)", () => {
    const tokens = createPassTokenStore();
    const decision = decidePushGate({
      action: "push",
      headSha: "head123",
      tokens,
      baseSha: "base000",
      autoPassOnNitOnly: true,
      reviewReport: makeReport({
        status: "ISSUES",
        findings: [nitFinding()],
        testExecution: { status: "FAIL", summary: "tests failed" },
      }),
    });
    expect(decision.verdict).toBe("block");
    expect(tokens.hasPass("head123")).toBe(false);
  });

  it("does NOT auto-pass when test execution is NOT_RUN (requires positive PASS)", () => {
    const tokens = createPassTokenStore();
    const decision = decidePushGate({
      action: "push",
      headSha: "head123",
      tokens,
      baseSha: "base000",
      autoPassOnNitOnly: true,
      reviewReport: makeReport({
        status: "ISSUES",
        findings: [nitFinding()],
        testExecution: { status: "NOT_RUN", summary: "no tests run" },
      }),
    });
    expect(decision.verdict).toBe("block");
    expect(tokens.hasPass("head123")).toBe(false);
  });

  it("does NOT auto-pass when test execution is absent (requires positive PASS)", () => {
    const tokens = createPassTokenStore();
    const decision = decidePushGate({
      action: "push",
      headSha: "head123",
      tokens,
      baseSha: "base000",
      autoPassOnNitOnly: true,
      reviewReport: makeReport({ status: "ISSUES", findings: [nitFinding()] }),
    });
    expect(decision.verdict).toBe("block");
    expect(tokens.hasPass("head123")).toBe(false);
  });

  it("does NOT auto-pass a CANNOT_REVIEW report (incomplete review must always block)", () => {
    const tokens = createPassTokenStore();
    const decision = decidePushGate({
      action: "push",
      headSha: "head123",
      tokens,
      baseSha: "base000",
      autoPassOnNitOnly: true,
      reviewReport: makeReport({
        status: "CANNOT_REVIEW",
        findings: [],
        testExecution: { status: "PASS", summary: "tests pass" },
      }),
    });
    expect(decision.verdict).toBe("block");
    expect(tokens.hasPass("head123")).toBe(false);
  });

  it("still ESCALATES on a CRITICAL security finding even with the flag ON", () => {
    const tokens = createPassTokenStore();
    const decision = decidePushGate({
      action: "push",
      headSha: "head123",
      tokens,
      baseSha: "base000",
      autoPassOnNitOnly: true,
      reviewReport: makeReport({
        status: "ISSUES",
        findings: [
          {
            severity: "CRITICAL",
            domain: "security",
            title: "RCE",
            file: "src/x.ts",
            rule: "no-rce",
            issue: "eval of user input",
            evidence: "eval(req.body)",
            suggestion: "don't",
          },
        ],
      }),
    });
    expect(decision.verdict).toBe("escalate");
    expect(tokens.hasPass("head123")).toBe(false);
  });
});
