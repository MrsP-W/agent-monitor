/** Comment-preserving profile patch parser. */
import { parseDocument } from 'yaml'
export { isAlias, isMap, isNode, isScalar, isSeq, Scalar, visit } from 'yaml'

/** Read a profile patch without evaluating its JavaScript expressions.
 * @param text - raw patch file.
 * @returns the editable YAML document, including parse diagnostics.
 */
export function parseProfileDocument(text: string) {
  return parseDocument(text, {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
  })
}
