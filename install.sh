#!/bin/bash
# Install script for NiCad Clone Detective Enhanced
# This script ensures all dependencies are properly installed

echo "Installing dependencies for NiCad Clone Detective Enhanced..."

# Check if npm is installed
if ! command -v npm &> /dev/null; then
    echo "Error: npm is not installed. Please install Node.js and npm first."
    exit 1
fi

# Install dependencies
echo "Installing npm dependencies..."
npm install

# Check for Anthropic SDK issues
echo "Checking Anthropic SDK installation..."
ANTHROPIC_ISSUE=$(npm list | grep anthropic | grep -i error || true)
if [[ ! -z "$ANTHROPIC_ISSUE" ]]; then
    echo "Fixing Anthropic SDK installation issues..."
    # Remove problematic packages
    npm uninstall anthropic @anthropic-ai/sdk
    # Reinstall with specific versions
    npm install anthropic@0.19.0 @anthropic-ai/sdk@0.16.0
fi

# Check for tree-sitter issues
TREESITTER_ISSUE=$(npm list | grep tree-sitter | grep -i error || true)
if [[ ! -z "$TREESITTER_ISSUE" ]]; then
    echo "Fixing tree-sitter installation issues..."
    npm uninstall tree-sitter tree-sitter-javascript tree-sitter-python tree-sitter-typescript tree-sitter-java
    npm install tree-sitter@0.20.6 tree-sitter-javascript@0.19.0 tree-sitter-python@0.20.4 tree-sitter-typescript@0.20.3 tree-sitter-java@0.20.1
fi

# Check for ChromaDB issues
CHROMADB_ISSUE=$(npm list | grep chromadb | grep -i error || true)
if [[ ! -z "$CHROMADB_ISSUE" ]]; then
    echo "Fixing ChromaDB installation issues..."
    npm uninstall chromadb
    npm install chromadb@1.8.1
fi

# Create necessary directories
echo "Creating required directories..."
mkdir -p data/embeddings
mkdir -p data/knowledge_base

# Set proper permissions
echo "Setting permissions..."
chmod -R 755 .

# Check if Ollama is installed
echo "Checking Ollama installation..."
if ! command -v ollama &> /dev/null; then
    echo "Ollama not found. Would you like to install it? (y/N)"
    read -r INSTALL_OLLAMA
    if [[ "$INSTALL_OLLAMA" =~ ^[Yy]$ ]]; then
        echo "Installing Ollama..."
        if [[ "$OSTYPE" == "linux-gnu"* ]]; then
            curl -fsSL https://ollama.ai/install.sh | sh
        elif [[ "$OSTYPE" == "darwin"* ]]; then
            if command -v brew &> /dev/null; then
                brew install ollama
            else
                curl -fsSL https://ollama.ai/install.sh | sh
            fi
        else
            echo "Please install Ollama manually from https://ollama.ai/download"
            echo "After installing, you can pull the recommended models with:"
            echo "ollama pull codellama"
            echo "ollama pull deepseek-coder"
        fi
        
        # Start Ollama service
        echo "Starting Ollama service..."
        ollama serve &
        
        # Wait for service to start
        echo "Waiting for Ollama service to start..."
        sleep 5
        
        # Pull recommended models
        echo "Would you like to pull recommended code models? (y/N)"
        read -r PULL_MODELS
        if [[ "$PULL_MODELS" =~ ^[Yy]$ ]]; then
            echo "Pulling CodeLlama (recommended for code tasks)..."
            ollama pull codellama
            
            echo "Would you like to pull additional models? (y/N)"
            read -r PULL_MORE
            if [[ "$PULL_MORE" =~ ^[Yy]$ ]]; then
                echo "Pulling DeepSeek Coder..."
                ollama pull deepseek-coder
                
                echo "Would you like a lightweight model for slower machines? (y/N)"
                read -r PULL_LIGHT
                if [[ "$PULL_LIGHT" =~ ^[Yy]$ ]]; then
                    echo "Pulling Phi-3..."
                    ollama pull phi3
                fi
            fi
        fi
    else
        echo "Skipping Ollama installation. You can install it later from https://ollama.ai"
    fi
else
    echo "Ollama is already installed"
    echo "Would you like to update existing models? (y/N)"
    read -r UPDATE_MODELS
    if [[ "$UPDATE_MODELS" =~ ^[Yy]$ ]]; then
        # Get list of installed models
        MODELS=$(ollama list)
        
        # Update each model
        echo "$MODELS" | while read -r model _; do
            if [[ ! -z "$model" && "$model" != "NAME" ]]; then
                echo "Updating $model..."
                ollama pull "$model"
            fi
        done
    fi
fi

echo "✅ Installation completed successfully!"
echo "You can now load the extension in VS Code with:"
echo "code --extensionDevelopmentPath=$PWD"
