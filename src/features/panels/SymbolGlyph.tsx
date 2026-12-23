import { glyphMask } from '../../map/icons';

/** The unit symbol itself, in the colour of the text around it. */
export function SymbolGlyph({ symbol }: { symbol: string }) {
    return <span className="symbol-glyph" aria-hidden style={{ maskImage: `url(${glyphMask(symbol)})`, WebkitMaskImage: `url(${glyphMask(symbol)})` }} />;
}
