import fs from "fs";
import path from "path";
import { v4 as uuidv4 } from "uuid";
import { config } from "../../configs/Config";

// Stored name: a unique prefix plus the uploaded file's own name, which keeps its extension.
export const storeConnectorPackage = async (fileName: string, content: Buffer): Promise<string> => {
    await fs.promises.mkdir(config.connector_package_dir, { recursive: true });
    const storedName = `${uuidv4()}-${path.basename(fileName)}`;
    await fs.promises.writeFile(path.join(config.connector_package_dir, storedName), content);
    return storedName;
};

// Only a plain file name inside the package folder; anything with a path part is refused.
export const resolveConnectorPackage = (fileName: string): string | undefined => {
    if (!fileName || path.basename(fileName) !== fileName || fileName.startsWith(".")) return undefined;
    const fullPath = path.join(config.connector_package_dir, fileName);
    return fs.existsSync(fullPath) ? fullPath : undefined;
};
