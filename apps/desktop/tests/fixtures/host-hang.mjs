// 测试夹具：完成 hello 后不响应 init，用来驱动启动超时。
const index = process.argv.indexOf('--generation');
const generation = index >= 0 ? process.argv[index + 1] : undefined;
if (generation && typeof process.send === 'function') {
  process.send({ type: 'hello', protocol: 1, generation, pid: process.pid });
}
setInterval(() => {}, 1000);
