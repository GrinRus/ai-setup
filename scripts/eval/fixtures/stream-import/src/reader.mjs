export async function* readRecords(source, options = {}) {
  let input = '';
  for await (const chunk of source) input += Buffer.from(chunk).toString('utf8');
  const lines = input.split('\n').filter(line => line.trim());
  for (let index = 0; index < lines.length; index++) {
    yield { line: index + 1, value: JSON.parse(lines[index]) };
  }
}
