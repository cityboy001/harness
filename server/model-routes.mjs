import { isDeepSeek, parseEndpoint, PublicError } from "./models.mjs";
import { readTextField } from "./request-fields.mjs";

function contextWindow(model) {
  if (isDeepSeek(model) && /^deepseek-(?:flash|v4-flash(?:-vision-exp)?|v4-pro)$/.test(model.model)) return 1_000_000;
}

export function registerModelRoutes({ route, config, store, completion, limit, user, id }) {
  const platform = {
    id: "platform",
    name: "DeepSeek",
    model: config.deepseekModel || "deepseek-flash",
    source: "platform",
    available: Boolean(config.deepseekKey),
    deepSeekCache: true,
  };
  platform.contextWindow = contextWindow({ ...platform, platform: true });
  const demo = {
    id: "demo",
    name: "待办演示",
    model: "内置示例",
    source: "demo",
    available: true,
  };
  function modelRow(modelId, owner) {
    const model = store.get(
      "SELECT * FROM models WHERE id = ? AND user_id = ?",
      modelId,
      owner,
    );
    if (!model) throw new PublicError(404, "模型配置不存在。");
    return model;
  }
  const modelView = (row) => ({
    id: row.id,
    name: row.name,
    baseUrl: row.base_url,
    model: row.model,
    contextWindow: contextWindow({ model: row.model, baseUrl: row.base_url }),
    deepSeekCache: Boolean(isDeepSeek({ baseUrl: row.base_url })),
    imageInput: row.image_input,
    source: "custom",
    available: true,
  });
  function modelConfig(modelId, owner) {
    if (modelId === "platform") {
      if (!config.deepseekKey)
        throw new PublicError(
          503,
          "平台 DeepSeek Key 尚未配置，请切换至自带模型。",
        );
      return {
        name: platform.name,
        model: platform.model,
        key: config.deepseekKey,
        baseUrl: "https://api.deepseek.com",
        platform: true,
      };
    }
    if (modelId === "demo" && config.demo) return demo;
    const row = modelRow(modelId, owner);
    return { ...modelView(row), key: store.decrypt(row) };
  }
  function readModel(value, existing) {
    const name = readTextField(value?.name, "配置名称", 48);
    const model = readTextField(value?.model, "模型名", 160);
    const baseUrl = parseEndpoint(readTextField(value?.baseUrl, "接口地址", 500)).href;
    const key =
      typeof value?.key === "string" && value.key.trim()
        ? readTextField(value.key, "API Key", 1024)
        : "";
    if (!key && (!existing || existing.base_url !== baseUrl))
      throw new PublicError(400, "请为该接口地址填写 API Key。");
    if (/[\r\n]/.test(key))
      throw new PublicError(400, "API Key 不能包含换行。");
    const imageInput = value.imageInput ?? existing?.image_input ?? "auto";
    if (!["auto", "native", "ocr"].includes(imageInput))
      throw new PublicError(400, "图片输入方式无效。");
    return { name, model, baseUrl, key, imageInput };
  }
  route("GET", "/models", async (request) => [
    platform,
    ...(config.demo ? [demo] : []),
    ...store
      .all(
        "SELECT * FROM models WHERE user_id = ? ORDER BY rowid",
        user(request).id,
      )
      .map(modelView),
  ]);
  route("POST", "/models", async (request, reply) => {
    const account = user(request);
    const value = readModel(request.body);
    if (
      store.get(
        "SELECT count(*) AS count FROM models WHERE user_id = ?",
        account.id,
      ).count >= 12
    )
      throw new PublicError(409, "已达到模型配置上限。");
    const modelId = id();
    store.run(
      "INSERT INTO models (id, user_id, name, base_url, model, secret, image_input) VALUES (?, ?, ?, ?, ?, ?, ?)",
      modelId,
      account.id,
      value.name,
      value.baseUrl,
      value.model,
      store.encrypt(value.key, modelId, account.id),
      value.imageInput,
    );
    return reply.code(201).send(modelView(modelRow(modelId, account.id)));
  });
  route("PUT", "/models/:id", async (request) => {
    const account = user(request);
    const row = modelRow(request.params.id, account.id);
    const value = readModel(request.body, row);
    const secret = value.key
      ? store.encrypt(value.key, row.id, account.id)
      : row.secret;
    store.run(
      "UPDATE models SET name = ?, base_url = ?, model = ?, secret = ?, image_input = ? WHERE id = ?",
      value.name,
      value.baseUrl,
      value.model,
      secret,
      value.imageInput,
      row.id,
    );
    return modelView(modelRow(row.id, account.id));
  });
  route("DELETE", "/models/:id", async (request) => {
    const row = modelRow(request.params.id, user(request).id);
    store.run("DELETE FROM models WHERE id = ?", row.id);
    return { ok: true };
  });
  route("POST", "/models/test", async (request) => {
    const account = user(request);
    limit("model-test:" + account.id, 8, 600000);
    const existing = request.body?.id
      ? modelRow(request.body.id, account.id)
      : undefined;
    const value = readModel(request.body, existing);
    await completion(
      { ...value, key: value.key || store.decrypt(existing) },
      [{ role: "user", content: "只回复「连接成功」。" }],
      16,
      { test: true },
    );
    return { ok: true };
  });

  return { platform, modelConfig };
}
