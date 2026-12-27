import { isIP } from "node:net";
import { birdCommand as compile, BirdInputError, type BirdCommand } from "../packages/contracts/src/bird-command.js";
import type { BirdOperation } from "../packages/contracts/src/bird-operations.js";
import { fail } from "./errors.js";

export type { BirdCommand };

export function birdCommand<Op extends BirdOperation>(op: Op, raw: unknown = {}): BirdCommand<Op> {
  try {
    const result = compile(op, raw);
    const a = result.args;
    for (const value of [a.target, a.address, a.predicate === "from" ? a.word : undefined]) {
      if (value && !isIP(value.split("/", 1)[0]!)) throw new BirdInputError("请输入有效的 IP 地址或前缀");
    }
    return result;
  } catch (error) {
    if (error instanceof BirdInputError) fail(400, error.message, "BIRD_PARAMETERS_INVALID");
    throw error;
  }
}
